import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerHooks } from "./server/hooks";
import { appendEvent, blockedDeps, claimLeaseUntil, newId, projectActivity, projectSessions, projectTasks, workflowRoot } from "./server/store";
import { refreshSummary, readSummary } from "./server/summarize";
import { agentDisplayNames } from "./server/names";
import { getRelayStatus, setRelayOptions } from "./server/relay";
import { disposeScheduler, getSchedulerStatus, tickScheduler, unlockDependents, writeSchedulerConfig } from "./server/scheduler";
import { boardActRpc, boardRpc, memorySetRpc, relaySetRpc, relayStatusRpc, schedulerSetRpc, schedulerStatusRpc } from "./shared/board";
import { homedir } from "node:os";
import { routeTask } from "./shared/routing.mjs";
import { projectWorklines } from "./shared/worklines.mjs";
import { availableT1Models } from "./server/balance.mjs";
import { readQuotaState, ensureRoutingConfig } from "./server/quota.mjs";
import { healthGate } from "./server/provider-health.mjs";
import { getCachedMemory, refreshMemory, readMemoryConfig, writeMemoryConfig } from "./server/memory.mjs";
import { answerQuestion, listAnswers, listQuestions } from "./server/questions";
import { listGoals, setGoal, takeGoal, setMilestones, addMilestone, completeMilestone, toggleChecklist, removeMilestone, markTurnStart, turnStartOf } from "./server/goals";
import { inspectCapabilities, runSkill } from "./server/capabilities";
import { askAnswerRpc, askListRpc, agentActRpc, attentionObserveRpc, attentionSeenRpc, capRpc, goalListRpc, goalSetRpc, monitorSnapshotRpc, permitDecideRpc, permitInboxRpc, shareExportRpc, skillRunRpc } from "./shared/parity";
import { buildMonitorSnapshot } from "./server/monitor";
import { observeAttention, seenAttention } from "./server/attention";
import { performAgentAction } from "./server/actions";
import { localQuotaUsageSource } from "./server/usage-source";
import { exportSession } from "./server/share";
import { decidePermit, disposePermits, listPendingPermits, recentDecisions } from "./server/permits";

/** 按任务自动选型创建新会话（同 relay 用高层 API：config.provider="provider/model"、prompt 首条、cwd 必填）。 */
export function dispatchTask(id: string, paseo: unknown, cwd?: string): { ok: boolean; message: string } {
  const task = projectTasks().find((candidate) => candidate.id === id);
  if (!task) return { ok: false, message: `没有这个任务：${id}` };
  if (task.status === "done" || task.status === "dropped") return { ok: false, message: "已结束的任务不能再派发" };
  const routing = task.routing ?? routeTask({ title: task.title, goal: task.goal }, availableT1Models(), readQuotaState(), healthGate(workflowRoot));
  // 未投递的留言（deliveredTo 为空）随派发塞进 prompt，让接手的 agent 一开工就看到
  const unread = (task.messages ?? []).filter((m) => m.deliveredTo.length === 0);
  const prompt = [
    "【任务板派发】按自动选型接手这个任务，从零执行并给出回执。",
    "",
    `任务：${task.title}`,
    `完成标准：${task.goal || "（未填写，按标题理解）"}`,
    `依赖：${task.deps?.length ? task.deps.join(", ") : "无"}`,
    `选型：${routing.provider}/${routing.model}（${routing.tier}）· ${routing.reason}`,
    ...(unread.length
      ? ["", "来自其他任务/agent 的留言：", ...unread.map((m) => `- [${m.from}] ${m.text}`)]
      : []),
    "",
    "要求：改了什么 / 怎么验证 / 还剩什么，写进回执；本会话是自动派发的，完成后用 wf_task_done 写回执（带 evidence 验证证据才算可交付）。",
  ].join("\n");
  try {
    // resolveAgentConfig 要求合并后 config 同时有 provider 和 cwd，缺 cwd 会抛
    // "createAgent requires provider and cwd"。relay 的 fallback 也显式带 cwd。
    const createCwd = cwd || homedir();
    // 高层 PaseoApi agents.create：cwd 是顶层必填字段，config.provider 是 "provider/model" 串；
    // 放错位置会被 resolveAgentConfig 判为缺 cwd（createAgent requires provider and cwd）。
    const handle = (paseo as { agents: { create: (o: Record<string, unknown>) => Promise<unknown> } }).agents.create({
      config: { provider: `${routing.provider}/${routing.model}`, modeId: routing.mode },
      cwd: createCwd,
      prompt,
    });
    void Promise.resolve(handle)
      .then((created) => {
        const agentId =
          (created as { id?: string; current?: () => { id?: string } | null })?.id ??
          (created as { current?: () => { id?: string } | null })?.current?.()?.id ??
          null;
        appendEvent(
          "task.dispatched",
          { id, agentId, provider: routing.provider, model: routing.model, tier: routing.tier },
          "user:board",
        );
        // 留言投递回执：随派发塞进 prompt 的留言，记一条 delivered（说了≠收到，要有回执）
        if (agentId && unread.length) {
          appendEvent("task.message_delivered", { id, agentId, msgIds: unread.map((m) => m.msgId) }, "plugin:dispatch");
        }
        console.log(`[workflow] 派发 ${id} → ${routing.provider}/${routing.model} 会话 ${agentId?.slice(0, 8) ?? "?"}`);
      })
      .catch((error) => {
        appendEvent("task.dispatch_failed", { id, error: (error as Error)?.message ?? String(error) }, "user:board");
        console.log(`[workflow] 派发失败 ${id}: ${(error as Error)?.message ?? error}`);
      });
    return { ok: true, message: `已按 ${routing.provider}/${routing.model} 派发 ${id}` };
  } catch (error) {
    return { ok: false, message: `派发失败：${(error as Error)?.message ?? error}` };
  }
}

export default function contribute(server: PluginServerContext) {
  const disposeHooks = registerHooks(server);
  ensureRoutingConfig(); // 确保低倍率映射表存在（可配置）
  server.registerUsageSource(localQuotaUsageSource());
  let boardSeen = false;

  // 缺摘要的会话按需补：每次请求最多补一个，失败由 summarize 自己节流，
  // 这样 opencode / copilot 这类本地无正文的会话也能靠 daemon 时间线补上
  const backfilling = new Set<string>();
  /** 失败的会话冷却 10 分钟，别让它一直排在最前面挡住其他会话 */
  const cooldown = new Map<string, number>();
  const backfill = (agentId: string, paseo: unknown) => {
    if (!agentId || backfilling.has(agentId) || readSummary(agentId)) return;
    if (Date.now() - (cooldown.get(agentId) ?? 0) < 600_000) return;
    backfilling.add(agentId);
    void refreshSummary({ agentId, paseo })
      .then((summary) => {
        if (summary) {
          console.log(`[workflow] 摘要补全 ${agentId.slice(0, 8)} → ${summary.name}`);
          cooldown.delete(agentId);
        } else {
          cooldown.set(agentId, Date.now());
          console.log(`[workflow] 摘要失败 ${agentId.slice(0, 8)}，10 分钟后再试`);
        }
      })
      .finally(() => backfilling.delete(agentId));
  };

  // 缓存最近一次 handler 拿到的 paseo（插件 handler 才暴露它），供定时调度器使用
  let lastPaseo: unknown = null;
  const tick = () => {
    if (!lastPaseo) return;
    try {
      tickScheduler(lastPaseo, dispatchTask);
    } catch (error) {
      console.log(`[scheduler] tick 异常：${(error as Error)?.message ?? error}`);
    }
  };

  server.handle(boardRpc, (_input, context) => {
    lastPaseo = context.paseo;
    const tasks = projectTasks();
    const sessions = projectSessions();
    const activity = projectActivity();
    const ownerNames = agentDisplayNames();
    if (!boardSeen) {
      boardSeen = true;
      const doing = sessions.filter((session) => session.status === "doing").length;
      const open = tasks.filter((task) => task.status === "open").length;
      console.log(
        `[workflow] 客户端已连上任务板：${tasks.length} 条任务（${open} 待认领）/ ${sessions.length} 个会话（${doing} 进行中）/ ${activity.length} 条活动`,
      );
    }

    const pending = sessions.find(
      (session) =>
        session.agentId &&
        !readSummary(session.agentId) &&
        !backfilling.has(session.agentId) &&
        Date.now() - (cooldown.get(session.agentId) ?? 0) > 600_000,
    );
    if (pending) backfill(pending.agentId, context.paseo);

    return {
      tasks: [
        ...tasks.map((task) => ({
          id: task.id,
          title: task.title,
          goal: task.goal,
          owner: task.owner,
          status: task.status,
          deps: task.deps,
          note: task.note,
          receipt: task.receipt,
          ownerName: task.owner ? ownerNames[task.owner] ?? undefined : undefined,
          routing: task.routing,
          dispatchedAgentId: task.dispatchedAgentId,
          workspaceId: task.workspaceId,
          priority: task.priority,
          leaseUntil: task.leaseUntil,
          attempts: task.attempts,
          blockedReason: task.blockedReason,
          needsInput: task.needsInput,
          usage: task.usage,
          reviewReady: task.reviewReady,
          delivered: task.delivered,
          evidence: task.evidence,
          pr: task.pr,
          messages: task.messages,
          updatedAt: task.updatedAt,
          source: "task" as const,
        })),
        ...sessions.map((session) => ({
          id: session.id,
          title: session.title,
          goal: session.goal,
          status: session.status,
          deps: [],
          note: session.note,
          receipt: session.receipt,
          agentId: session.agentId || undefined,
          workspaceId: session.workspaceId ?? session.id.replace(/^w-/, ""),
          updatedAt: session.updatedAt,
          source: "session" as const,
        })),
      ],
      activity,
      lines: projectWorklines(tasks),
      memory: getCachedMemory(),
    };
  });

  // 任务板上的人工操作：只改人工登记的任务，session 投影出来的只读
  server.handle(boardActRpc, (input, context) => {
    if (input.action === "create") {
      const title = input.title?.trim();
      if (!title) return { ok: false, message: "标题不能为空" };
      const id = newId("t");
      // 强制自动选型：任何新建入口的选型由系统决定，不接受手填 provider/model
      const routing = routeTask({ title, goal: input.goal }, availableT1Models(), readQuotaState(), healthGate(workflowRoot));
      appendEvent(
        "task.created",
        {
          id,
          title,
          goal: input.goal?.trim() || undefined,
          deps: input.deps ?? [],
          priority: input.priority ?? 0,
          owner: "user",
          routing,
        },
        "user:board",
      );
      const brief = `${routing.provider}/${routing.model}（${routing.tier}）· ${routing.reason}`;
      return { ok: true, id, message: `已创建 ${id}：${title}｜自动选型 ${brief}` };
    }
    if (input.action === "dispatch") {
      if (!input.id) return { ok: false, message: "缺少任务 id" };
      return dispatchTask(input.id, context.paseo, input.cwd);
    }
    if (!input.id) return { ok: false, message: "缺少任务 id" };
    const task = projectTasks().find((candidate) => candidate.id === input.id);
    if (!task) return { ok: false, message: `没有这个任务：${input.id}` };
    if (input.action === "claim") {
      const allTasks = projectTasks();
      const waiting = blockedDeps(task, allTasks);
      if (waiting.length > 0) {
        const reason = `前置任务还没完成：${waiting.join(", ")}`;
        appendEvent("task.blocked", { id: input.id, reason }, "user:board");
        return { ok: false, message: `不能认领 ${input.id}：${reason}` };
      }
      appendEvent("task.claimed", { id: input.id, owner: "user", leaseUntil: claimLeaseUntil() }, "user:board");
      return { ok: true, message: `已认领 ${input.id}` };
    }
    if (input.action === "done") {
      appendEvent(
        "task.done",
        {
          id: input.id,
          receipt: input.receipt?.trim() || "界面标记完成（无回执）",
          evidence: input.evidence?.trim() || undefined,
          pr: input.pr?.trim() || undefined,
        },
        "user:board",
      );
      const unlocked = unlockDependents(input.id);
      const tail = unlocked.length ? ` · 已解锁下游 ${unlocked.join(", ")}` : "";
      return { ok: true, message: `已完成 ${input.id}${tail}` };
    }
    if (input.action === "review_ready") {
      const evidence = input.evidence?.trim();
      if (!evidence) return { ok: false, message: "标可交付必须带验证证据（evidence）：done≠可交付" };
      appendEvent("task.review_ready", { id: input.id, evidence, pr: input.pr?.trim() || undefined }, "user:board");
      return { ok: true, message: `已标可交付 ${input.id}` };
    }
    if (input.action === "delivered") {
      appendEvent("task.delivered", { id: input.id, pr: input.pr?.trim() || undefined }, "user:board");
      return { ok: true, message: `已确认交付 ${input.id}` };
    }
    if (input.action === "message") {
      const text = input.text?.trim();
      if (!text) return { ok: false, message: "留言不能为空" };
      appendEvent("task.message", { id: input.id, msgId: newId("m"), from: "user", text }, "user:board");
      return { ok: true, message: `已留言到 ${input.id}` };
    }
    appendEvent("task.updated", { id: input.id, status: "open" }, "user:board");
    return { ok: true, message: `已重新打开 ${input.id}` };
  });

  server.handle(relayStatusRpc, () => getRelayStatus());
  server.handle(relaySetRpc, (input) => {
    setRelayOptions(input);
    const status = getRelayStatus();
    return { ok: true, message: `接力开关已更新：enabled=${status.enabled} dryRun=${status.dryRun}` };
  });

  server.handle(schedulerStatusRpc, () => getSchedulerStatus());
  server.handle(schedulerSetRpc, (input) => {
    const next = writeSchedulerConfig(input);
    return {
      ok: true,
      message: `调度器：enabled=${next.enabled} dryRun=${next.dryRun} autoDispatch=${next.autoDispatch}`,
    };
  });

  server.handle(memorySetRpc, (input) => {
    const next = writeMemoryConfig(input);
    return {
      ok: true,
      message: `内存门闸：gateEnabled=${next.gateEnabled} high=提交${next.highCommitPct}%/物理${next.highPhysPct}%`,
    };
  });

  // 交互台（对齐 Qoder：结构化提问 / 目标轮次预算 / 能力台账）
  server.handle(askListRpc, () => ({ questions: listQuestions(), history: listAnswers() }));
  server.handle(askAnswerRpc, (input) => answerQuestion(input.id, input));
  server.handle(goalListRpc, () => ({ goals: listGoals() }));
  server.handle(goalSetRpc, async (input, context) => {
    const id = input.agentId;
    const { getGoal, nextAutoDrive } = await import("./server/goals");
    const { setUnattendedMode, restoreMode } = await import("./server/agent-mode");
    const handle = (context.paseo as { agents?: { ref?: (id: string) => {
      current?: () => unknown;
      refresh?: () => Promise<unknown>;
      send?: (text: string) => Promise<void>;
    } } }).agents?.ref?.(id);
    let refreshed: unknown = null;
    if (handle?.refresh) { try { refreshed = await handle.refresh(); } catch { /* 读不到快照就不切模式 */ } }
    // modesFromHandle 要的是 agent 快照本身：availableModes / currentModeId 挂在它身上。
    // 之前传的是剥过一层的 .availableModes 数组，于是模式列表恒空、priorModeId 恒 null——切模式和恢复都没生效过。
    const current = handle?.current?.()
      ?? ((refreshed as { agent?: unknown } | null | undefined)?.agent ?? (typeof refreshed === "object" ? refreshed : null));
    const before = getGoal(id);
    let result: { ok: boolean; message: string };

    if (input.clear) {
      result = setGoal(id, { reset: true, status: "paused", autoMode: false });
    } else if (input.take) {
      result = takeGoal(input.targetAgentId ?? "", id);
    } else if (input.milestoneOp) {
      switch (input.milestoneOp) {
        case "set": result = setMilestones(id, input.checklist ?? []); break;
        case "add": result = addMilestone(id, { title: input.milestoneTitle, verificationCommand: input.verificationCommand, dependsOn: input.dependsOn, checklist: input.checklist }); break;
        case "complete": result = completeMilestone(id, input.milestoneId ?? "", "", input.notes); break;
        case "check": result = toggleChecklist(id, input.milestoneId ?? "", input.checkIndex ?? 0, input.checkDone); break;
        case "remove": result = removeMilestone(id, input.milestoneId ?? ""); break;
      }
    } else {
      // 设目标/改状态时，autoMode 显式传入才改；默认 set 由调用方（wf_goal/popover）传 true
      result = setGoal(id, input);
    }

    const after = getGoal(id);
    const wantMode = Boolean(after?.autoMode);
    const hadMode = Boolean(before?.autoMode);
    let modeNote = "";
    // 只要目标是 active 且 autoMode 开着却没切成功，就重试：原来的门闸要求 autoMode 从 false 翻到 true，
    // 第一次失败（如那一刻读不到 availableModes）之后就再也不试，d80ce5c4 的 originalModeId 因此恒 null
    if (wantMode && after?.status === "active" && (!hadMode || !after?.unattendedModeId || after?.unattendedModeId !== before?.unattendedModeId)) {
      const r = await setUnattendedMode(id, current, after?.originalModeId ?? null);
      // 切换结果只落在按钮回执里，弹层一关就查不到为什么没切；进事件流才留得住证据
      appendEvent("goal.mode", { agentId: id, ok: r.ok, from: r.priorModeId ?? null, to: r.modeId ?? null, message: r.message }, "plugin:goal");
      if (r.ok) {
        setGoal(id, { originalModeId: r.priorModeId ?? null, unattendedModeId: r.modeId ?? null });
        modeNote = ` · ${r.message}`;
      } else modeNote = ` · 模式切换失败：${r.message}`;
    } else if (!wantMode && hadMode) {
      const r = await restoreMode(id, before?.originalModeId);
      setGoal(id, { originalModeId: null, unattendedModeId: null });
      modeNote = r.ok ? ` · ${r.message}` : ` · 恢复模式失败：${r.message}`;
    }
    // 目标完成/暂停时也恢复原模式（即使 autoMode 开关没变）
    if (wantMode && after?.status !== "active" && before?.status === "active" && after?.originalModeId) {
      const r = await restoreMode(id, after.originalModeId);
      setGoal(id, { originalModeId: null, unattendedModeId: null, autoMode: false });
      modeNote += r.ok ? ` · 目标结束，${r.message}` : "";
    }
    // 空闲的会话点「发布」不会产生任何 turn.after，自动驱动等不到触发点，看着就是"点了没继续"。
    // 所以模式切完之后当场催一轮；正在跑/在等拍板的会话交给 turn.after，不重复催。
    const snap = current as {
      status?: string;
      requiresAttention?: boolean;
      lastUserMessageAt?: string | null;
    } | null | undefined;
    // 一轮跑到一半才设目标时 agent.turn.before 早就过去了，activeSince 恒 null → 「用时」冻在 0
    // （实测 d80ce5c4 那轮 14:17 起、14:34 设目标，卡了 20 分钟 0s）。起点按可信度回捞：
    // ① 钩子当场记的轮起点（最准，插件重载后表是空的）→ ② lastUserMessageAt（触发本轮的那条消息）→ ③ 设目标此刻。
    let tickNote = "";
    if (after?.status === "active" && snap?.status === "running" && !getGoal(id)?.activeSince) {
      const fromHook = turnStartOf(id);
      const fromMessage = snap.lastUserMessageAt ? Date.parse(snap.lastUserMessageAt) : NaN;
      markTurnStart(id, fromHook ?? (Number.isFinite(fromMessage) ? fromMessage : undefined));
      const seeded = getGoal(id)?.activeSince ?? 0;
      appendEvent("goal.turn_start_seeded", {
        agentId: id,
        activeSince: seeded || null,
        minutesBack: seeded ? Math.round((Date.now() - seeded) / 600) / 10 : 0,
        source: fromHook ? "hook" : Number.isFinite(fromMessage) ? "lastUserMessageAt" : "goalSetTime",
      }, "plugin:goal");
      tickNote = " · 本轮计时按真实轮起点起算";
    }
    let driveNote = "";
    if (after?.autoDrive && after.status === "active" && snap?.status === "idle" && !snap.requiresAttention && handle?.send) {
      const text = nextAutoDrive(id, "completed", "publish");
      if (text) {
        try {
          await handle.send(text);
          driveNote = ` · 会话空闲，已催第 ${getGoal(id)?.autoDriveTurns ?? 1} 轮`;
        } catch (error) {
          driveNote = ` · 催轮失败：${(error as Error)?.message ?? error}`;
        }
      }
    }
    return { ...result, message: `${result.message}${modeNote}${tickNote}${driveNote}` };
  });
  server.handle(capRpc, (input, context) => inspectCapabilities(context.paseo, input.agentId));
  server.handle(skillRunRpc, (input, context) => runSkill(context.paseo, input.agentId, input.name, input.args));
  server.handle(permitInboxRpc, async (input, context) => ({ pending: await listPendingPermits(context.paseo), recent: recentDecisions() }));
  server.handle(permitDecideRpc, (input, context) => decidePermit(context.paseo, input));
  server.handle(monitorSnapshotRpc, (input, context) => buildMonitorSnapshot(context.paseo, input.agentId));
  server.handle(attentionObserveRpc, input => observeAttention(input));
  server.handle(attentionSeenRpc, input => seenAttention(input.agentId, input.key));
  server.handle(agentActRpc, (input, context) => performAgentAction(context.paseo, input));
  server.handle(shareExportRpc, (input, context) => exportSession(context.paseo, input));

  const cfg = getSchedulerStatus();
  const timer = setInterval(tick, cfg.pollMs);
  timer.unref?.();

  // 内存快照后台刷新：调度门闸与 UI 都读这份缓存，避免每次 tick/请求都起 PowerShell
  void refreshMemory();
  const memTimer = setInterval(() => {
    void refreshMemory(readMemoryConfig());
  }, readMemoryConfig().refreshMs);
  memTimer.unref?.();

  return () => {
    clearInterval(timer);
    clearInterval(memTimer);
    disposeScheduler();
    disposePermits();
    disposeHooks();
  };
}
