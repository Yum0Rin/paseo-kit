import type { PluginButtonBehavior, PluginClientContext } from "@getpaseo/plugin/client";
import { attentionObserveRpc, attentionSeenRpc, goalListRpc } from "../shared/parity";
import { attentionKeyOf, type AttentionState } from "../shared/attention";
import { ding } from "./ding";
import { GoalPopover } from "./goal-popover";

type AgentListResult = Awaited<ReturnType<PluginClientContext["paseo"]["agents"]["list"]>>;
type AgentEntry = AgentListResult["entries"][number];
type Agent = AgentEntry["agent"];
type PillRegistration = ReturnType<PluginClientContext["addComposerPill"]>;

/**
 * SDK 契约：`update(patch)` 只更新表现层，「Supply a complete behavior to replace it」——
 * 一旦 patch 里带 behavior，宿主就替换交互、重建锚点，正在输入的 popover 会被关掉。
 * 所以 behavior 只在首次注册时给，之后靠引用稳定的对象 + 值变化脏检查，绝不每次 update 都新建对象。
 */
const GOAL_BEHAVIOR: PluginButtonBehavior = { kind: "popover", Content: GoalPopover };

export function registerMonitorPills(client: PluginClientContext, controller: AbortController): () => void {
  let stopped = false;
  const agents = new Map<string, Agent>();
  const pills = new Map<string, PillRegistration>();
  const goalPills = new Map<string, PillRegistration>();
  const pillSigs = new Map<string, string>();
  const goalPillSigs = new Map<string, string>();
  const monitorBehaviors = new Map<string, { key: string; behavior: PluginButtonBehavior }>();
  const goals = new Map<string, { objective: string; status: string; turnsUsed: number; maxTurns: number | null; overLimit: boolean }>();
  const workspaceButtons = new Map<string, { remove(): void }>();
  const attentionStates = new Map<string, AttentionState | null>();
  const observationKeys = new Map<string, string>();
  const pendingAttention = new Map<string, Promise<void>>();

  function removeAgent(agentId: string) {
    pills.get(agentId)?.remove();
    pills.delete(agentId);
    goalPills.get(agentId)?.remove();
    goalPills.delete(agentId);
    pillSigs.delete(agentId);
    goalPillSigs.delete(agentId);
    monitorBehaviors.delete(agentId);
    goals.delete(agentId);
    attentionStates.delete(agentId);
    observationKeys.delete(agentId);
  }

  /** 每 10s 拉一次目标列表，给 composer pill 显示状态徽章 + 进度 */
  function fetchGoals() {
    if (stopped) return;
    void client.rpc(goalListRpc, {}).then(result => {
      if (stopped) return;
      goals.clear();
      for (const g of result.goals) goals.set(g.agentId, g);
      render();
    }).catch(error => {
      if (!controller.signal.aborted) console.warn("[workflow] goal list failed", error);
    });
  }
  const goalTimer = setInterval(fetchGoals, 10_000);

  function markSeen(agentId: string, key: string) {
    void client.rpc(attentionSeenRpc, { agentId, key }).then(result => {
      if (stopped) return;
      attentionStates.set(agentId, result.attention);
      render();
    }).catch(error => {
      if (!controller.signal.aborted) console.warn("[workflow] mark attention seen failed", error);
    });
  }

  /** 监控 pill 的菜单：只在「标记已见」这一项的可见性变化时重建，其余情况复用同一引用 */
  function monitorBehavior(agent: Agent, workspaceId: string, seenVisible: boolean): PluginButtonBehavior {
    const key = `${workspaceId}|${seenVisible ? 1 : 0}`;
    const cached = monitorBehaviors.get(agent.id);
    if (cached?.key === key) return cached.behavior;
    const behavior: PluginButtonBehavior = {
      kind: "menu",
      items: [
        { kind: "item", id: "monitor", title: "打开任务监控", icon: "Gauge", behavior: { kind: "action", onPress: () => client.openPanel("monitor", { workspaceId, agentId: agent.id }) } },
        { kind: "item", id: "approvals", title: "打开待批 / 待答交互台", icon: "Inbox", behavior: { kind: "action", onPress: () => client.openScreen({ screenId: "parity" }) } },
        { kind: "item", id: "seen", title: "标记为已见（不代替处理）", icon: "Check", visible: seenVisible, behavior: { kind: "action", onPress: () => { const cur = attentionStates.get(agent.id); if (cur) markSeen(agent.id, cur.key); } } },
        { kind: "separator", id: "separator" },
      ],
    };
    monitorBehaviors.set(agent.id, { key, behavior });
    return behavior;
  }

  function render() {
    if (stopped) return;
    for (const agentId of [...pills.keys()]) if (!agents.has(agentId)) removeAgent(agentId);
    for (const agent of agents.values()) {
      const workspaceId = agent.workspaceId;
      if (!workspaceId) continue;
      const attention = agent.requiresAttention || Boolean(agent.attentionReason);
      const state = attentionStates.get(agent.id);
      const disabled = Boolean(agent.archivedAt);
      const label = attention ? state?.status === "seen" ? "已见" : "待办" : "监控";
      const title = attention
        ? `任务监控：${state?.status === "seen" ? "已见，仍待处理" : "需要处理"}${agent.title ? ` · ${agent.title}` : ""}`
        : "任务监控";
      const seenVisible = attention && state?.status === "unseen";
      const behaviorKey = `${workspaceId}|${seenVisible ? 1 : 0}`;
      // 只有值真变了才 update，且不带 behavior：流式输出时 agent_update 每秒多次，
      // 带着新 behavior 反复替换交互会把正在打字的弹层关掉
      const sig = `${title}${label}${disabled ? 1 : 0}`;
      const behaviorStale = monitorBehaviors.get(agent.id)?.key !== behaviorKey;
      const existing = pills.get(agent.id);
      if (existing) {
        if (behaviorStale || pillSigs.get(agent.id) !== sig) {
          pillSigs.set(agent.id, sig);
          existing.update({
            title, label, disabled,
            ...(behaviorStale ? { behavior: monitorBehavior(agent, workspaceId, seenVisible) } : {}),
          });
        }
      } else {
        pillSigs.set(agent.id, sig);
        pills.set(agent.id, client.addComposerPill({
          id: `workflow-monitor-${agent.id}`,
          workspaceId,
          agentId: agent.id,
          button: { icon: "Gauge", title, label, disabled, behavior: monitorBehavior(agent, workspaceId, seenVisible) },
        }));
      }

      // 目标 pill：每个对话常驻，显示目标状态/进度；点开 popover 开关目标与里程碑
      const g = goals.get(agent.id);
      // 不写 emoji：pill 已经带 Lucide 的 Target 矢量图标，再挂个 🎯 是两个图标，且字号不一致
      const goalLabel = !g ? "设目标"
        : g.status === "active" ? `${g.turnsUsed}${g.maxTurns ? ` / ${g.maxTurns}` : ""} 轮`
        : g.status === "paused" ? "已暂停"
        : g.status === "complete" ? "已完成" : "已阻塞";
      const goalTitle = g
        ? `目标（${g.status === "active" ? "进行中" : g.status}）：${g.objective}${g.overLimit ? " · 已超预算" : ""}`
        : "这个对话还没设目标，点开设置";
      const goalSig = `${goalLabel}${goalTitle}${disabled ? 1 : 0}`;
      const goalExisting = goalPills.get(agent.id);
      if (goalExisting) {
        if (goalPillSigs.get(agent.id) !== goalSig) {
          goalPillSigs.set(agent.id, goalSig);
          goalExisting.update({ title: goalTitle, label: goalLabel, disabled });
        }
      } else {
        goalPillSigs.set(agent.id, goalSig);
        goalPills.set(agent.id, client.addComposerPill({
          id: `workflow-goal-${agent.id}`,
          workspaceId,
          agentId: agent.id,
          button: { icon: "Target", title: goalTitle, label: goalLabel, disabled, behavior: GOAL_BEHAVIOR },
        }));
      }

      if (!workspaceButtons.has(workspaceId)) {
        workspaceButtons.set(workspaceId, client.addHeaderButton({
          id: `workflow-monitor-${workspaceId.replaceAll("_", "-")}`,
          workspaceId,
          button: {
            title: "任务监控",
            icon: "Gauge",
            behavior: { kind: "action", onPress: () => client.openPanel("monitor-board", { workspaceId }) },
          },
        }));
      }
    }
    const liveWorkspaces = new Set([...agents.values()].map(agent => agent.workspaceId).filter((id): id is string => Boolean(id)));
    for (const workspaceId of [...workspaceButtons.keys()]) {
      if (!liveWorkspaces.has(workspaceId)) {
        workspaceButtons.get(workspaceId)?.remove();
        workspaceButtons.delete(workspaceId);
      }
    }
  }

  function observe(agent: Agent) {
    const attention = agent.requiresAttention || Boolean(agent.attentionReason);
    const key = attentionKeyOf({
      active: attention,
      turnId: agent.activeTurn?.turnId,
      reason: agent.attentionReason,
      timestamp: agent.attentionTimestamp,
    });
    const signature = `${key}:${agent.title ?? ""}:${agent.provider}`;
    if (observationKeys.get(agent.id) === signature) return;
    observationKeys.set(agent.id, signature);
    const prior = pendingAttention.get(agent.id) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(async () => {
      if (stopped) return;
      const attention = agent.requiresAttention || Boolean(agent.attentionReason);
      const result = await client.rpc(attentionObserveRpc, {
        agentId: agent.id,
        active: attention,
        turnId: attention ? agent.activeTurn?.turnId : undefined,
        reason: attention ? agent.attentionReason ?? undefined : undefined,
        timestamp: attention ? agent.attentionTimestamp ?? undefined : undefined,
        title: agent.title ?? undefined,
        provider: agent.provider,
      });
      if (stopped) return;
      attentionStates.set(agent.id, result.attention);
      if (result.shouldNotify) void ding(agent.attentionReason === "permission" ? "two" : "one");
      render();
    }).catch(error => {
      if (observationKeys.get(agent.id) === signature) observationKeys.delete(agent.id);
      if (!controller.signal.aborted) console.warn("[workflow] attention observation failed", error);
    });
    pendingAttention.set(agent.id, next);
  }

  function sync() {
    render();
    for (const agent of agents.values()) observe(agent);
  }

  void client.paseo.agents.list({ subscribe: {}, signal: controller.signal }).then(result => {
    if (stopped) {
      void result.subscription.release().catch(() => undefined);
      return;
    }
    for (const entry of result.entries) agents.set(entry.agent.id, entry.agent);
    sync();
    result.subscription.subscribe({
      snapshot(snapshot) {
        agents.clear();
        for (const entry of snapshot.entries) agents.set(entry.agent.id, entry.agent);
        sync();
      },
      update(message) {
        if (message.type !== "agent_update" || message.payload.kind !== "upsert") return;
        agents.set(message.payload.agent.id, message.payload.agent);
        sync();
      },
      error(error) { console.warn("[workflow] agent pill subscription failed", error); },
    });
  }).catch(error => {
    if (!controller.signal.aborted) console.warn("[workflow] monitor pill registration failed", error);
  });

  fetchGoals();

  return () => {
    stopped = true;
    clearInterval(goalTimer);
    controller.abort();
    for (const item of pills.values()) item.remove();
    for (const item of goalPills.values()) item.remove();
    for (const item of workspaceButtons.values()) item.remove();
    agents.clear();
    pills.clear();
    goalPills.clear();
    pillSigs.clear();
    goalPillSigs.clear();
    monitorBehaviors.clear();
    goals.clear();
    workspaceButtons.clear();
    attentionStates.clear();
    observationKeys.clear();
    pendingAttention.clear();
  };
}
