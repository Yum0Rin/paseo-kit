/**
 * 「任务监控」数据：1:1 照搬 Qoder 桌面端 chat.taskMonitor 的版式要素——
 * 目标卡（状态徽标 + 已执行 x 轮/最多 y 轮 + 已持续 时:分:秒）与任务清单进度
 * （current/total/completed，blockedBy 未完成即视为阻塞），数据全部来自本插件已有真源
 * （tasks 事件流、goals.json、原生 pendingPermissions、questions.jsonl），不另建状态。
 */
import { projectBoardTasks, projectWorkspaceSessions } from "./store";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getGoal, listGoals, progressLine } from "./goals";
import { listQuestions } from "./questions";
import { listPendingPermits } from "./permits";
import { agentDisplayNames } from "./names";
import type { monitorSnapshotSchema } from "../shared/parity";
import { z } from "zod";
import { buildErrorCards } from "../shared/actions";
import { readQuotaState } from "./quota.mjs";
import { getAttention, listActiveAttention, observeAgentAttention } from "./attention";
import { readEvents } from "./store";
import { handoffBlock, latestHandoff } from "./handoff";

type Snapshot = z.infer<typeof monitorSnapshotSchema>;

const ORDER = ["doing", "needs_input", "blocked", "open", "done", "dropped"];

async function listAgents(paseo: unknown): Promise<Record<string, unknown>[]> {
  const result = await (paseo as { agents?: { list?: (o: unknown) => Promise<{ entries?: Record<string, unknown>[] }> } })
    ?.agents?.list?.({ includeBackground: true, page: { limit: 100 } });
  return (result?.entries ?? []).filter(agent => Boolean(agent) && typeof agent === "object");
}

async function refreshAgent(paseo: unknown, agentId: string): Promise<Record<string, unknown> | null> {
  const handle = (paseo as { agents?: { ref?: (id: string) => {
    current?: () => unknown;
    refresh?: () => Promise<unknown>;
  } } })?.agents?.ref?.(agentId);
  if (!handle) return null;
  let detail = handle.current?.();
  if (!detail || typeof detail !== "object") {
    try {
      detail = await handle.refresh?.();
    } catch {
      return null;
    }
  }
  if (!detail && typeof handle.current === "function") detail = handle.current();
  return detail && typeof detail === "object" ? detail as Record<string, unknown> : null;
}

function attentionForSummary(agent: Record<string, unknown>) {
  const agentId = String(agent.id ?? "");
  if (!agentId) return null;
  if (!("requiresAttention" in agent) && !("attentionReason" in agent) && !("attentionTimestamp" in agent)) {
    return getAttention(agentId);
  }
  return observeAgentAttention({
    id: agentId,
    title: typeof agent.title === "string" ? agent.title : undefined,
    provider: typeof agent.provider === "string" ? agent.provider : undefined,
    requiresAttention: Boolean(agent.requiresAttention || agent.attentionReason),
    attentionReason: typeof agent.attentionReason === "string" ? agent.attentionReason : undefined,
    attentionTimestamp: typeof agent.attentionTimestamp === "string" ? agent.attentionTimestamp : undefined,
    activeTurn: agent.activeTurn && typeof agent.activeTurn === "object" ? agent.activeTurn as { turnId?: string } : undefined,
  });
}

/** Qoder w9e()：任一依赖未完成就算被阻塞 */
function blockedByOpen(task: { id: string; deps: string[] }, all: ReturnType<typeof projectBoardTasks>): string[] {
  return (task.deps ?? []).filter(dep => {
    const target = all.find(t => t.id === dep);
    return target && target.status !== "done" && target.status !== "dropped";
  });
}

/** Qoder _It()：current 取第一个进行中，其次第一个未被阻塞的待办，再退化为任意待办（1 起） */
function progress(tasks: ReturnType<typeof projectBoardTasks>) {
  const done = tasks.filter(t => t.status === "done").length;
  const open = tasks.filter(t => t.status !== "done" && t.status !== "dropped");
  const blockedIds = new Set(tasks.filter(t => blockedByOpen(t, tasks).length > 0).map(t => t.id));
  const currentTask =
    open.find(t => t.status === "doing") ??
    open.find(t => t.status === "needs_input") ??
    open.find(t => !blockedIds.has(t.id)) ??
    open[0];
  const current = currentTask ? open.indexOf(currentTask) + 1 : done > 0 ? tasks.length : 0;
  return { current, total: tasks.length, completed: done, open: open.length, blocked: blockedIds.size, allCompleted: open.length === 0 && tasks.length > 0 };
}

function matchesAgent(task: ReturnType<typeof projectBoardTasks>[number], ids: string[], names: string[]) {
  // 会话投影任务直接按 agentId 认领；人工任务仍按派发目标 / owner 匹配
  if (task.agentId && ids.includes(task.agentId)) return true;
  const owner = (task.owner ?? "").toLowerCase();
  return ids.some(id => owner.includes(id.slice(0, 8))) || names.some(n => n && owner === n.toLowerCase());
}

/** 从磁盘 agent json 兜底读 workspaceId（daemon 列表缺项时用） */
function diskWorkspaceId(agentId: string): string {
  const root = join(homedir(), ".paseo", "agents");
  if (!existsSync(root)) return "";
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const f = join(root, d.name, `${agentId}.json`);
      if (!existsSync(f)) continue;
      const meta = JSON.parse(readFileSync(f, "utf8"));
      return String(meta.workspaceId ?? "");
    }
  } catch {
    // ignore
  }
  return "";
}

/** 工作区标题：从 workspaces.json 读，没有则退回 id */
function workspaceTitle(workspaceId: string): string {
  const path = join(homedir(), ".paseo", "projects", "workspaces.json");
  if (!existsSync(path)) return workspaceId;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const list = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? []);
    const found = list.find((w: Record<string, unknown>) => String(w.workspaceId ?? "") === workspaceId);
    if (found) return String(found.title ?? found.displayName ?? workspaceId);
  } catch {
    // 读不到就用 id
  }
  return workspaceId;
}

/** 会话为空 = 看板模式（工作区面板用）：任务给全量，待办给所有会话的 */
async function buildBoardSnapshot(paseo: unknown): Promise<Snapshot> {
  const list = await listAgents(paseo);
  const attentionById = new Map<string, NonNullable<ReturnType<typeof getAttention>>>();
  for (const agent of list) {
    const state = attentionForSummary(agent);
    if (state) attentionById.set(state.agentId, state);
  }
  for (const state of listActiveAttention()) {
    if (!attentionById.has(state.agentId)) attentionById.set(state.agentId, state);
  }
  const attentionItems = [...attentionById.values()].filter(state => state.active);
  const knownAgentIds = new Set([...list.map(agent => String(agent.id ?? "")), ...attentionById.keys()]);
  const allTasks = projectBoardTasks();
  const tasks = allTasks.slice(0, 40);
  const active = listGoals().filter(g => g.status === "active").sort((a, b) => b.turnsUsed - a.turnsUsed)[0];
  return {
    agent: { id: "", title: `看板 · ${knownAgentIds.size} 个会话`, alias: "", provider: "", workspaceId: "", status: "", lastError: null, activeTurn: false },
    attention: null,
    attentionItems,
    goal: active
      ? {
          objective: active.objective,
          status: active.status,
          turnsUsed: active.turnsUsed,
          maxTurns: active.maxTurns,
          overLimit: (active.maxTurns ?? 0) > 0 && active.turnsUsed >= (active.maxTurns ?? 0),
          timeUsedSeconds: active.timeUsedSeconds,
          progressLine: progressLine(active.agentId ?? "") ?? "",
          milestones: active.milestones ?? [],
          etaSeconds: active.etaSeconds ?? null,
          ownerAgentId: active.ownerAgentId,
        }
      : null,
    progress: progress(allTasks),
    workspace: null,
    tasks: tasks
      .slice()
      .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status))
      .map((t, i) => ({
        no: i + 1,
        id: t.id,
        title: t.title,
        status: t.status,
        owner: t.owner,
        deps: t.deps ?? [],
        blockedBy: blockedByOpen(t, allTasks),
        note: t.note,
        evidence: t.evidence,
        needsInput: t.needsInput,
        delivered: t.delivered,
        source: t.source,
        agentId: t.agentId,
        receipt: t.receipt,
      })),
    permits: await listPendingPermits(paseo),
    questions: listQuestions(),
    usage: null,
    quota: null,
    errorCards: [],
    scope: "board",
    generatedAt: new Date().toISOString(),
  };
}

export async function buildMonitorSnapshot(paseo: unknown, agentId: string): Promise<Snapshot> {
  if (!agentId) return buildBoardSnapshot(paseo);
  const list = await listAgents(paseo);
  let raw = list.find(e => String(e.id ?? "") === agentId);
  if (!raw) raw = (await refreshAgent(paseo, agentId)) ?? undefined;
  const usage = (raw?.usage ?? null) as Record<string, unknown> | null;
  const names = agentDisplayNames();
  const name = names[agentId] ?? String(raw?.title ?? raw?.name ?? "");

  const allTasks = projectBoardTasks();
  const workspaceId = String(raw?.workspaceId ?? "") || diskWorkspaceId(agentId);
  // 聚焦当前工作区：只取本工作区的会话与人工任务，不再退回全量 57 条混排
  const wsSessions = projectWorkspaceSessions(workspaceId);
  const wsAgentIds = new Set(wsSessions.map(s => s.agentId).filter(Boolean));
  wsAgentIds.add(agentId);
  const mine = allTasks.filter(t => {
    // 会话投影按 agentId；人工任务按派发目标或 owner
    if (t.source === "session") return t.agentId ? wsAgentIds.has(t.agentId) : false;
    return matchesAgent(t, [...wsAgentIds], name ? [name] : []);
  });
  const tasks = mine.slice(0, 40);
  const scope = agentId ? "agent" : "board";

  // 三段式：计划=session.goal，进度=status+note，产物=receipt/evidence/pr（从人工任务按 agentId 补）
  const artifactsByAgent = new Map<string, { evidence?: string; pr?: string }>();
  for (const t of allTasks) {
    if (!t.agentId) continue;
    if (t.evidence || t.pr) artifactsByAgent.set(t.agentId, { evidence: t.evidence, pr: t.pr });
  }
  const handoffEvents = readEvents();
  const workspaceView = workspaceId
    ? {
        id: workspaceId,
        title: workspaceTitle(workspaceId),
        sessions: wsSessions.map(s => {
          const artifacts = artifactsByAgent.get(s.agentId);
          const handoff = latestHandoff(handoffEvents, "workspace", workspaceId, s.agentId);
          return {
            agentId: s.agentId,
            title: s.title,
            provider: s.provider,
            status: s.status,
            goal: s.goal,
            note: s.note,
            receipt: s.receipt,
            evidence: artifacts?.evidence,
            pr: artifacts?.pr,
            updatedAt: s.updatedAt,
            handoff: handoffBlock(handoff) || undefined,
          };
        }),
      }
    : null;

  const goal = getGoal(agentId);
  const questions = listQuestions().filter(q => q.agentId === agentId);
  const permits = (await listPendingPermits(paseo)).filter(p => p.agentId === agentId);
  const provider = String(raw?.provider ?? "");
  const quota = readQuotaState();
  const quotaView = provider.startsWith("codebuddy")
    ? { exhausted: quota.codebuddy === true, detail: quota.detail.codebuddy }
    : provider.startsWith("workbuddy")
      ? { exhausted: quota.workbuddy === true, detail: quota.detail.workbuddy }
      : null;
  const goalFull = listGoals().find(g => g.agentId === agentId);
  const goalView = goal
    ? {
        objective: goal.objective,
        status: goal.status,
        turnsUsed: goal.turnsUsed,
        maxTurns: goal.maxTurns,
        overLimit: (goal.maxTurns ?? 0) > 0 && goal.turnsUsed >= (goal.maxTurns ?? 0),
        timeUsedSeconds: Math.round(goal.timeUsedSeconds),
        progressLine: progressLine(agentId) ?? "",
        milestones: goalFull?.milestones ?? [],
        etaSeconds: goalFull?.etaSeconds ?? null,
        ownerAgentId: goalFull?.ownerAgentId,
      }
    : null;
  const errorValue = raw?.lastError;
  const lastError = typeof errorValue === "string"
    ? errorValue
    : errorValue && typeof errorValue === "object"
      ? String((errorValue as { message?: unknown; error?: unknown }).message ?? (errorValue as { error?: unknown }).error ?? JSON.stringify(errorValue))
      : null;
  const attention = raw ? attentionForSummary(raw) : getAttention(agentId);

  return {
    agent: {
      id: agentId,
      title: String(raw?.title ?? raw?.name ?? ""),
      alias: name || undefined,
      provider,
      workspaceId: String(raw?.workspaceId ?? ""),
      status: String(raw?.status ?? ""),
      lastError,
      activeTurn: Boolean(raw?.activeTurn),
    },
    attention,
    attentionItems: [],
    goal: goalView,
    quota: quotaView,
    errorCards: buildErrorCards({ lastError, status: String(raw?.status ?? ""), activeTurn: Boolean(raw?.activeTurn), goal: goalView, quota: quotaView }),
    progress: progress(mine),
    workspace: workspaceView,
    tasks: tasks
      .slice()
      .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status))
      .map((t, i) => ({
        no: i + 1,
        id: t.id,
        title: t.title,
        status: t.status,
        owner: t.owner,
        deps: t.deps ?? [],
        blockedBy: blockedByOpen(t, allTasks),
        note: t.note,
        evidence: t.evidence,
        needsInput: t.needsInput,
        delivered: t.delivered,
        source: t.source,
        agentId: t.agentId,
        receipt: t.receipt,
      })),
    permits,
    questions,
    usage: usage
      ? {
          inputTokens: Number(usage.inputTokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? 0),
          totalCostUsd: Number(usage.totalCostUsd ?? 0),
          contextMax: Number(usage.contextWindowMaxTokens ?? 0) || undefined,
          contextUsed: Number(usage.contextWindowUsedTokens ?? 0) || undefined,
        }
      : null,
    scope,
    generatedAt: new Date().toISOString(),
  };
}
