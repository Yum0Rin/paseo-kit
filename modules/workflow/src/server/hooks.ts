import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { applyNames, disposeNameTimers } from "./names";
import { disposeRelay, handleTurnAfter, initRelay } from "./relay";
import { refreshSummary } from "./summarize";
import { appendEvent, workflowRoot } from "./store";
import { loadEventState } from "./event-store.mjs";
import { onAgentClosed, syncTaskFromAgent } from "./scheduler";
import { buildTaskTools } from "./tasks";
import { buildAskTool, disposeQuestions } from "./questions";
import { buildGoalTools, recordTurn, nextAutoDrive, markTurnStart, markTurnEnd, noteTurnStart, noteTurnFinish } from "./goals";
import { shareSelfTest } from "./share";
import { observeAgentAttention } from "./attention";
import { LifecycleGate } from "./lifecycle";
import { forgetPermission, rememberPermission } from "./permits";
import { writeTurnDraft, writeCloseHandoff } from "./handoff-writer";
import { buildHandoffTool, workspaceIdForCwd } from "./handoff-tool";
import { disposeWatchdog, initWatchdog } from "./watchdog.mjs";

let shareChecked = false;
const lifecycle = new LifecycleGate();
/** 伪自动驱动：正在发继续消息的 agent，防止并发重复 */
const driving = new Set<string>();
/**
 * 最近一次 hook 拿到的 paseo 句柄：watchdog 定时器不在 hook 里，只能在事件发生时搭车缓存。
 * reload 等活模式操作要求这里非空；dryRun 下用不到。
 */
let latestPaseo: PluginHookContext["paseo"] | null = null;

function refreshAttention(
  paseo: PluginHookContext["paseo"],
  agentId: string,
  isCurrent: () => boolean = () => lifecycle.current(agentId)?.isCurrent() ?? true,
) {
  void paseo.agents.ref(agentId).refresh().then(snapshot => {
    if (snapshot && isCurrent()) observeAgentAttention(snapshot.agent);
  }).catch((error: unknown) => {
    console.log(`[workflow] attention 对账失败 ${agentId.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
  });
}

/** 审计钩子：把 agent 生命周期与每轮结果写进同一份事件日志。 */
export function registerHooks(server: PluginServerContext): () => void {
  initRelay();
  // 启动自报：确认运行实例走的是快照+尾部读取，而不是旧的全量重放
  const persisted = loadEventState(workflowRoot);
  console.log(
    `[workflow] 事件存储 snapshot=${persisted.snapshot ? "yes" : "no"} tasks=${persisted.tasks.length} recent=${persisted.events.length} tail=${persisted.tailEvents.length} throughLine=${persisted.throughLine}`,
  );
  // 轮次外失联检测：默认 dryRun 只观测；reload 干预需 watchdog.json 显式 allowReload=true
  initWatchdog({ root: workflowRoot, getPaseo: () => latestPaseo });
  server.addHook("agent.open.before", async ({ request }) => {
    lifecycle.invalidate(request.agentId);
    if (request.purpose === "interactive") {
      request.tools.push(
        ...buildTaskTools(request.cwd),
        buildAskTool(),
        ...buildGoalTools(),
        buildHandoffTool(workspaceIdForCwd(request.cwd)),
      );
    }
    return request;
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    // 无条件记下本轮真实起点：这一刻可能还没登记目标，等设目标时再回溯就来不及了
    const startedAt = Date.now();
    noteTurnStart(agent.id, startedAt);
    lifecycle.startTurn(agent.id, turnId);
    markTurnStart(agent.id, startedAt);
  });

  server.addHook("agent.create.after", async ({ agent }) => {
    appendEvent(
      "agent.created",
      { agentId: agent.id, provider: agent.provider, workspaceId: agent.workspaceId, cwd: agent.cwd, title: agent.title },
      "daemon",
    );
  });

  server.addHook("agent.close.after", async ({ agent }, context) => {
    // 定稿在 invalidate 前写：此时 token 仍有效；失败不影响关闭主流程
    void writeCloseHandoff({ agent: { id: agent.id, workspaceId: agent.workspaceId ?? "", provider: agent.provider, title: agent.title }, paseo: context.paseo })
      .then((ok) => { if (ok) console.log(`[handoff] 定稿 ${agent.id.slice(0, 8)}`); })
      .catch((error: unknown) => console.log(`[handoff] 定稿失败 ${agent.id.slice(0, 8)}: ${(error as Error)?.message ?? error}`));
    lifecycle.invalidate(agent.id);
    appendEvent(
      "agent.closed",
      { agentId: agent.id, provider: agent.provider, workspaceId: agent.workspaceId, title: agent.title },
      "daemon",
    );
    // 防孤儿：派发出去的会话被关闭，但任务还 doing → 立即回收重排
    onAgentClosed(agent.id);
    markTurnEnd(agent.id);
    noteTurnFinish(agent.id);
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
    latestPaseo = context.paseo;
    const current = lifecycle.tokenForTurn(agent.id, turnId);
    const isCurrent = () => current.isCurrent();
    // 一次性真机自检：导出解析必须拿真实时间线验，假数据测不出形状差异
    if (!shareChecked) {
      shareChecked = true;
      void shareSelfTest(context.paseo).then(line => console.log(`[share] ${line}`));
    }
    appendEvent(
      "turn.finished",
      {
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        provider: agent.provider,
        outcome: outcome.kind,
        error: outcome.kind === "failed" ? outcome.error.message : undefined,
      },
      `agent:${agent.id}`,
    );

    // handoff 草稿：每轮写一次，乱序旧轮次由 isCurrent 挡掉
    if (isCurrent()) {
      writeTurnDraft({
        agent: { id: agent.id, workspaceId: agent.workspaceId ?? "", provider: agent.provider, title: agent.title },
        turnId,
        outcomeKind: outcome.kind,
        errorMessage: outcome.kind === "failed" ? outcome.error.message : undefined,
        paseo: context.paseo,
      });
    }

    // 每轮结束都把 agent 名与单会话工作区名换成模型摘要的名字；
    // 多会话共用的工作区不跟着改，避免互相覆盖
    void (async () => {
      try {
        const summary = await refreshSummary({ agentId: agent.id, paseo: context.paseo, isCurrent });
        if (!isCurrent() || !summary?.name) return;
        await applyNames({
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          name: summary.name,
          revision: summary.at,
          isCurrent,
        });
      } catch (error) {
        console.log(`[workflow] 自动命名失败 ${agent.id.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
      }
    })();

    // 目标轮次与用时记账（对齐 Qoder goal_state）；迟到旧轮次不重复计数
    if (isCurrent()) {
      recordTurn(agent, outcome.kind);
      noteTurnFinish(agent.id);
      // 伪自动驱动：目标 active + autoDrive + 本轮成功 + 未超预算时，自动给本会话发继续消息。
      // 护栏全在 nextAutoDrive 里；driving 防止并发重复驱动同一会话。
      const text = nextAutoDrive(agent.id, outcome.kind);
      if (text && !driving.has(agent.id)) {
        driving.add(agent.id);
        void (async () => {
          // needs_input 停：读原生快照，agent 正在等用户拍板/授权时不催它
          const handle = (context.paseo as { agents?: { ref?: (id: string) => { current?: () => unknown } } })
            .agents?.ref?.(agent.id);
          const current = handle?.current?.() as { requiresAttention?: boolean; attentionReason?: string | null } | null | undefined;
          if (current?.requiresAttention || (current?.attentionReason && current.attentionReason !== "finished")) {
            appendEvent("goal.auto_drive_paused", { agentId: agent.id, reason: current.attentionReason ?? "attention" }, `agent:${agent.id}`);
            return;
          }
          const sender = handle as { send?: (text: string) => Promise<void> } | undefined;
          if (!sender?.send) return;
          await sender.send(text);
          appendEvent("goal.auto_drive_sent", { agentId: agent.id, text: text.slice(0, 160) }, `agent:${agent.id}`);
          console.log(`[goal] 自动驱动 ${agent.id.slice(0, 8)} 发下一轮`);
        })().catch((error: unknown) => {
          console.log(`[goal] 自动驱动发送失败 ${agent.id.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
        }).finally(() => {
          driving.delete(agent.id);
        });
      }
    }

    // 会话→任务双向同步：读原生 attention/usage 回写任务（needs_input + 成本）
    if (isCurrent()) {
      syncTaskFromAgent(agent.id, context.paseo);
      refreshAttention(context.paseo, agent.id, isCurrent);
    }

    // 供应商罢工（显式失败 / 零产出静默完成）时自动换供应商接力
    if (!isCurrent()) return;
    void handleTurnAfter({
      agent: {
        id: agent.id,
        workspaceId: agent.workspaceId,
        provider: agent.provider,
        cwd: agent.cwd,
        title: agent.title,
      },
      outcome: {
        kind: outcome.kind,
        error: outcome.kind === "failed" ? { message: outcome.error.message } : undefined,
      },
      paseo: context.paseo,
      isCurrent,
    }).catch((error) => {
      console.log(`[relay] 接力异常 ${agent.id.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
    });
  });

  server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    latestPaseo = context.paseo;
    rememberPermission(agent.id, request.id);
    appendEvent("permission.requested", { agentId: agent.id, request }, `agent:${agent.id}`);
    refreshAttention(context.paseo, agent.id);
  });

  server.addHook("agent.permission.after", async ({ agent, requestId }, context) => {
    forgetPermission(agent.id, requestId);
    appendEvent("permission.resolved", { agentId: agent.id, requestId }, `agent:${agent.id}`);
    // 权限已处理 → 若任务处于 needs_input，读原生快照确认后解除
    syncTaskFromAgent(agent.id, context.paseo);
    refreshAttention(context.paseo, agent.id);
  });

  server.addHook("workspace.create.after", async ({ workspace }) => {
    appendEvent("workspace.created", { workspaceId: workspace.id, cwd: workspace.cwd, name: workspace.name }, "daemon");
  });

  return () => {
    lifecycle.invalidateAll();
    disposeNameTimers();
    disposeRelay();
    disposeWatchdog();
    disposeQuestions();
  };
}
