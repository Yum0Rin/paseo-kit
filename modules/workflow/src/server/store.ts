import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSummary } from "./summarize";
import {
  appendEventLine,
  loadEventState,
  newId as eventNewId,
  projectTasksFromEvents,
  readAllEvents as readAllEventsRaw,
} from "./event-store.mjs";
import type { StoredEvent } from "./event-store.mjs";

/** 唯一真源：追加式事件日志。任务、job、审计都从它投影出来。 */
export const workflowRoot = join(homedir(), ".paseo", "workflow");
export const eventsPath = join(workflowRoot, "events.jsonl");

/** 2 小时内有新对话就算「进行中」；超过就归已完成（关闭的另算）。 */
export const ACTIVE_WINDOW_MS = 2 * 60 * 60 * 1000;

/** 会话最后活动时间；解析不出来就当「很久以前」，别让它冒充新会话。 */
function stampOf(meta: Record<string, unknown>): number {
  for (const key of ["lastActivityAt", "updatedAt", "createdAt"]) {
    const raw = meta[key];
    if (typeof raw !== "string") continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return Number.NEGATIVE_INFINITY;
}

export type WorkflowEvent = StoredEvent;

export interface TaskRouting {
  provider: string;
  model: string;
  tier: "T0" | "T1" | "T2";
  mode: string;
  reason: string;
  signals: string[];
  balanceStale: boolean;
}

export interface Task {
  id: string;
  title: string;
  goal?: string;
  owner?: string;
  status: "open" | "doing" | "blocked" | "needs_input" | "done" | "dropped";
  deps: string[];
  workspaceId?: string;
  note?: string;
  receipt?: string;
  /** 自动选型结果，新建时由 routeTask 决定，任务板上只读展示 */
  routing?: TaskRouting;
  dispatchedAgentId?: string;
  /** 调度：优先级（越大越先派），默认 0 */
  priority: number;
  /** 调度：认领/派发租约到期时间 ISO，过期未进展可被回收 */
  leaseUntil?: string;
  /** 调度：重排次数，超 maxAttempts 转 blocked */
  attempts: number;
  /** 调度：阻塞/回收原因 */
  blockedReason?: string;
  /** 跟随原生：agent 在等我确认（attentionReason=permission / workspace needs_input） */
  needsInput?: boolean;
  /** 跟随原生：turn_completed/usage_updated 的 usage 累加，不自建计费 */
  usage?: { input: number; output: number; cost: number };
  /** 可交付：done 且带验证证据(evidence)才置 true；"done≠可交付"（报告 G5 探针思想） */
  reviewReady?: boolean;
  /** 已交付：用户确认合并/验收后置 true，移出待 review 队列 */
  delivered?: boolean;
  /** 验证证据（测试/typecheck 回执摘要），可交付门闸的依据 */
  evidence?: string;
  /** PR/分支链接，供导出交付清单 */
  pr?: string;
  /** agent 间留言（追加，投影只保留最近 50 条）；deliveredTo 记已投递的 agentId */
  messages?: TaskMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface TaskMessage {
  msgId: string;
  ts: string;
  from: string;
  text: string;
  deliveredTo: string[];
}

export function appendEvent(type: string, data: Record<string, unknown>, actor = "plugin"): WorkflowEvent {
  const event: WorkflowEvent = { ts: new Date().toISOString(), actor, type, data };
  appendEventLine(workflowRoot, event);
  return event;
}

/** 最近事件窗口（快照 recentEvents + 尾部增量）；历史审计用 readAllEvents。 */
export function readEvents(): WorkflowEvent[] {
  return loadEventState(workflowRoot).events as WorkflowEvent[];
}

/** 全量事件，仅审计/导出/手动归档用；不要放进每次 board.list。 */
export function readAllEvents(): WorkflowEvent[] {
  return readAllEventsRaw(workflowRoot) as WorkflowEvent[];
}

/** id 生成只有一份（server/event-store.mjs），这里只做兼容导出。 */
export { eventNewId as newId };

/**
 * 事件折叠成任务表：折叠实现只有一份（server/event-store.mjs），
 * server 与 wf.mjs 共用，避免 task.updated / task.done 的字段处理两处漂移。
 *
 * 不传 events 时走快照 + 尾部增量，不再全量重放；
 * 传 events 时按旧行为从零折叠（自检/回放用）。
 */
export function projectTasks(events?: WorkflowEvent[]): Task[] {
  if (events) return projectTasksFromEvents(events) as Task[];
  const state = loadEventState(workflowRoot);
  // 克隆，避免调用方修改缓存里的任务对象
  return state.tasks.map((raw) => {
    const task = raw as Task;
    return {
      ...task,
      deps: [...(task.deps ?? [])],
      usage: task.usage ? { ...task.usage } : undefined,
      messages: task.messages?.map((msg) => ({ ...msg, deliveredTo: [...(msg.deliveredTo ?? [])] })),
    };
  });
}

/** 租约时长：认领/派发后多久没进展就算过期（默认 30 分钟，可被 scheduler 配置覆盖）。 */
export const DEFAULT_LEASE_MS = 30 * 60 * 1000;

/** 认领/派发时算租约到期时间。 */
export function claimLeaseUntil(leaseMs = DEFAULT_LEASE_MS): string {
  return new Date(Date.now() + leaseMs).toISOString();
}

/**
 * 依赖门闸：返回前置任务里还没 done/dropped（视为已完成）的 id。
 * 三个 claim 入口共用，避免各写一份判定漂移。
 */
export function blockedDeps(task: Task, allTasks: Task[]): string[] {
  const byId = new Map(allTasks.map((candidate) => [candidate.id, candidate]));
  return task.deps.filter((depId) => {
    if (depId === task.id) return true; // 自依赖永远不算满足，防止环
    const dep = byId.get(depId);
    if (!dep) return true; // 前置不存在 → 视为未满足，宁可保守阻塞
    return dep.status !== "done" && dep.status !== "dropped";
  });
}

export function formatTasks(tasks: Task[]): string {
  if (tasks.length === 0) return "（空）";
  return tasks
    .map((task) => {
      const owner = task.owner ? ` @${task.owner}` : "";
      const deps = task.deps.length > 0 ? ` deps=${task.deps.join(",")}` : "";
      const note = task.note ? ` | ${task.note}` : "";
      return `${task.id} [${task.status}] ${task.title}${owner}${deps}${note}`;
    })
    .join("\n");
}

export interface Activity {
  ts: string;
  kind: "agent" | "turn" | "job" | "tool" | "workspace" | "permission" | "relay" | "task" | "message" | "memory";
  text: string;
  /** 连续同类事件合并后的条数，默认 1 */
  count: number;
  /** 事件能解析到的会话（agentId / relayAgentId / 同任务派发过的会话），供界面深链接 */
  agentId?: string;
}

export interface SessionCard {
  id: string;
  /** 用来按需补摘要，不下发给客户端 */
  agentId: string;
  title: string;
  provider: string;
  status: "open" | "doing" | "blocked" | "needs_input" | "done";
  goal?: string;
  note: string;
  receipt?: string;
  updatedAt: string;
  /** 所属工作区 id：监控按工作区聚焦时用 */
  workspaceId?: string;
}

/**
 * 单个 agent 的会话卡（状态跟随 Paseo 原生字段，不自建已读判定）。
 * projectSessions（每工作区取最新 agent）与 projectWorkspaceSessions（工作区全部会话）共用。
 */
function toSessionCard(
  workspaceId: string,
  workspaceTitle: string,
  agent: Record<string, unknown>,
  turns: Map<string, number>,
): SessionCard {
  const lastStatus = String(agent.lastStatus ?? "idle");
  const agentId = String(agent.id ?? "");
  const turnMs = turns.get(agentId);
  const convMs = transcriptMtime(agentId);
  const activityMs = turnMs ?? convMs ?? Number.NEGATIVE_INFINITY;
  const updatedAt = Number.isFinite(activityMs)
    ? new Date(activityMs).toISOString()
    : String(agent.updatedAt ?? agent.createdAt ?? new Date().toISOString());
  const idleMs = Number.isFinite(activityMs) ? Date.now() - activityMs : Number.POSITIVE_INFINITY;
  const provider = String(agent.provider ?? "-");
  const attentionReason = typeof agent.attentionReason === "string" ? agent.attentionReason : null;
  let status: SessionCard["status"];
  if (agent.requiresAttention && (attentionReason === "permission" || attentionReason === "finished"))
    status = "needs_input";
  else if (lastStatus === "error" || agent.requiresAttention) status = "blocked";
  else if (lastStatus === "closed") status = "done";
  else if (idleMs < ACTIVE_WINDOW_MS) status = "doing";
  else status = "done";
  const summary = readSummary(agentId);
  return {
    id: `w-${workspaceId}`,
    agentId,
    title: workspaceTitle || summary?.name || "(未命名会话)",
    provider,
    status,
    goal: summary?.goal,
    note: `${provider} · ${STATUS_LABEL[lastStatus] ?? lastStatus}${status === "needs_input" ? ` · 等你确认(${attentionReason ?? "attention"})` : ""}${summary ? ` · ${summary.note}` : ""}`,
    receipt: summary?.receipt,
    updatedAt,
    workspaceId,
  };
}

const STATUS_LABEL: Record<string, string> = {
  running: "运行中",
  idle: "空闲",
  closed: "已结束",
  error: "出错",
  initializing: "启动中",
};

/** 会话正文索引：sessionId → jsonl 路径，60 秒刷新一次 */
const transcriptIndex = new Map<string, string>();
let transcriptIndexAt = 0;
const transcriptTail = new Map<string, { mtimeMs: number; text: string }>();

function refreshTranscriptIndex(): void {
  if (Date.now() - transcriptIndexAt < 60_000) return;
  transcriptIndexAt = Date.now();
  for (const provider of [".codebuddy-cn2", ".codebuddy"]) {
    const projects = join(homedir(), provider, "projects");
    if (!existsSync(projects)) continue;
    let dirs: string[];
    try {
      dirs = readdirSync(projects);
    } catch {
      continue;
    }
    for (const dir of dirs) {
      const path = join(projects, dir);
      let files: string[];
      try {
        files = readdirSync(path);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        transcriptIndex.set(file.slice(0, -6), join(path, file));
      }
    }
  }
}

/** 会话最后一条助手回复：只读文件尾部，按 mtime 缓存，避免每轮全量解析 */
/** 会话正文（jsonl）的最后修改时间——「对话有没有更新」只能看这个。 */
function transcriptMtime(sessionId: string): number | null {
  if (!sessionId) return null;
  refreshTranscriptIndex();
  const path = transcriptIndex.get(sessionId);
  if (!path) return null;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** 每个 agent 最近一次「对话推进」的时间：优先 turn.finished 事件，其次正文 mtime。 */
function lastTurnTimes(): Map<string, number> {
  const state = loadEventState(workflowRoot);
  return new Map(Object.entries(state.lastTurnTimes));
}

function lastAssistantSnippet(sessionId: string): string | undefined {
  refreshTranscriptIndex();
  const path = transcriptIndex.get(sessionId);
  if (!path) return undefined;
  let mtimeMs: number;
  let size: number;
  try {
    const stat = statSync(path);
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    return undefined;
  }
  const cached = transcriptTail.get(sessionId);
  if (cached && cached.mtimeMs === mtimeMs) return cached.text || undefined;

  let text = "";
  try {
    const start = Math.max(0, size - 200_000);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    const lines = buffer.toString("utf8").split("\n");
    for (let index = lines.length - 1; index >= 0 && !text; index -= 1) {
      const line = lines[index].trim();
      if (!line.startsWith("{")) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== "message" || entry.role !== "assistant") continue;
      const parts = Array.isArray(entry.content) ? entry.content : [];
      const joined = parts
        .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? String((part as { text: string }).text) : ""))
        .join("")
        .trim();
      if (joined) text = joined.replace(/\s+/g, " ").trim();
    }
  } catch {
    // 读不到就当没有
  }
  transcriptTail.set(sessionId, { mtimeMs, text });
  return text || undefined;
}

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function stamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return sameDay ? `${hh}:${mm}` : `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${hh}:${mm}`;
}

/**
 * 把「真实存在的会话」投影成看板卡片：开着的算进行中，出错的算阻塞，
 * 关掉的算已完成，没有会话的工作区算待认领。这样四个分组不用人工登记也会动。
 */
export function projectSessions(): SessionCard[] {
  const workspacesPath = join(homedir(), ".paseo", "projects", "workspaces.json");
  if (!existsSync(workspacesPath)) return [];

  let workspaces: Array<Record<string, unknown>>;
  try {
    const parsed = JSON.parse(readFileSync(workspacesPath, "utf8"));
    workspaces = Array.isArray(parsed) ? parsed : (parsed.workspaces ?? []);
  } catch {
    return [];
  }

  const agentsRoot = join(homedir(), ".paseo", "agents");
  const newest = new Map<string, Record<string, unknown>>();
  if (existsSync(agentsRoot)) {
    for (const dir of readdirSync(agentsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const dirPath = join(agentsRoot, dir.name);
      let files: string[];
      try {
        files = readdirSync(dirPath);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        let meta: Record<string, unknown>;
        try {
          meta = JSON.parse(readFileSync(join(dirPath, file), "utf8"));
        } catch {
          continue;
        }
        const workspaceId = typeof meta.workspaceId === "string" ? meta.workspaceId : undefined;
        if (!workspaceId) continue;
        const stamp = stampOf(meta);
        const prev = newest.get(workspaceId);
        if (!prev || stamp > stampOf(prev)) newest.set(workspaceId, meta);
      }
    }
  }

  const cards: SessionCard[] = [];
  const turns = lastTurnTimes();
  for (const workspace of workspaces) {
    if (workspace.archivedAt || workspace.background) continue;
    const workspaceId = String(workspace.workspaceId ?? "");
    if (!workspaceId) continue;
    const title = String(workspace.title ?? workspace.displayName ?? "(未命名工作区)");
    const agent = newest.get(workspaceId);
    if (!agent) {
      cards.push({
        id: `w-${workspaceId}`,
        agentId: "",
        title,
        provider: "-",
        status: "open",
        note: "空工作区，没有会话",
        updatedAt: String(workspace.updatedAt ?? workspace.createdAt ?? new Date().toISOString()),
      });
      continue;
    }
    // 判定「对话有没有更新」只看两样：turn.finished 事件、会话正文 mtime。
    // agent meta 的 lastActivityAt 不可信——daemon 重启会统一刷成「117 分钟前」，
    // 几天前的会话因此冒充进行中。没有这两样证据的一律算已完成。
    cards.push(toSessionCard(workspaceId, title, agent, turns));
  }
  return cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * 按 workspaceId 取该工作区下的所有会话（不是每工作区一张卡）。
 * 监控聚焦当前工作区时用；状态判定与 projectSessions 共用 toSessionCard，口径一致。
 */
export function projectWorkspaceSessions(workspaceId: string): SessionCard[] {
  if (!workspaceId) return [];
  const agentsRoot = join(homedir(), ".paseo", "agents");
  const turns = lastTurnTimes();
  const cards: SessionCard[] = [];
  if (existsSync(agentsRoot)) {
    for (const dir of readdirSync(agentsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const dirPath = join(agentsRoot, dir.name);
      let files: string[];
      try {
        files = readdirSync(dirPath);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        let meta: Record<string, unknown>;
        try {
          meta = JSON.parse(readFileSync(join(dirPath, file), "utf8"));
        } catch {
          continue;
        }
        if (meta.workspaceId !== workspaceId) continue;
        cards.push(toSessionCard(workspaceId, "", meta, turns));
      }
    }
  }
  return cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * 三处共用的任务真源：人工登记的任务 + 用户实际开的对话投影。
 * 任务板、任务监控、交互台都读这一份，避免「板上有 46 张会话卡、监控却只算 11 条人工任务」的口径割裂。
 * 会话投影本身跟随 Paseo 原生状态字段（requiresAttention / lastStatus），不另建已读判定。
 */
export interface BoardTask {
  id: string;
  title: string;
  status: Task["status"];
  owner?: string;
  deps: string[];
  note?: string;
  receipt?: string;
  evidence?: string;
  pr?: string;
  needsInput?: boolean;
  delivered?: boolean;
  /** task = 人工登记；session = 用户在工作区开的对话自动投影 */
  source: "task" | "session";
  /** 对应会话 id：人工任务取派发目标，会话投影取自身 */
  agentId?: string;
  updatedAt: string;
}

export function projectBoardTasks(): BoardTask[] {
  const manual: BoardTask[] = projectTasks().map((task) => ({
    id: task.id,
    title: task.title,
    status: task.status,
    owner: task.owner,
    deps: task.deps ?? [],
    note: task.note,
    receipt: task.receipt,
    evidence: task.evidence,
    pr: task.pr,
    needsInput: task.needsInput,
    delivered: task.delivered,
    source: "task",
    agentId: task.dispatchedAgentId || undefined,
    updatedAt: task.updatedAt,
  }));
  const fromSessions: BoardTask[] = projectSessions().map((session) => ({
    id: session.id,
    title: session.title,
    status: session.status,
    deps: [],
    note: session.note,
    receipt: session.receipt,
    source: "session",
    agentId: session.agentId || undefined,
    updatedAt: session.updatedAt,
  }));
  return [...manual, ...fromSessions];
}

/** 工作区名常是「uuid + 第一句话」，去掉前缀再截断；空则退回目录名。 */
function workspaceLabel(data: Record<string, unknown>): string {
  const raw = typeof data.name === "string" ? data.name : "";
  const stripped = raw.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, "").trim();
  if (stripped) return clip(stripped, 28);
  const cwd = typeof data.cwd === "string" ? data.cwd.split(/[\\/]/).filter(Boolean).pop() : undefined;
  return clip(cwd ?? raw ?? data.workspaceId, 28);
}

/** 最近活动：事件日志直接投影，不需要人工登记，所以任务板不会永远是空的。 */
export function projectActivity(events: WorkflowEvent[] = readEvents(), limit = 12): Activity[] {
  const titles = new Map<string, string>();
  for (const event of events) {
    if (event.type === "agent.created" && typeof event.data.agentId === "string" && event.data.title) {
      titles.set(event.data.agentId, clip(event.data.title, 24));
    }
  }

  const feed: Activity[] = [];
  // 任务 → 会话：只有 agentId 的事件（如 turn.finished）不带任务号，而带任务号的事件（done/留言）
  // 也想知道是哪个会话，所以先按时间扫一遍，把同一条任务上最近一次派发的会话记下来
  const taskAgent = new Map<string, string>();
  for (const event of events) {
    if (typeof event.data.agentId === "string" && typeof event.data.id === "string") {
      taskAgent.set(event.data.id, event.data.agentId);
    }
  }
  for (const event of events) {
    const data = event.data;
    const who = typeof data.agentId === "string" ? titles.get(data.agentId) : undefined;
    let kind: Activity["kind"];
    let text: string;
    switch (event.type) {
      case "agent.created":
        kind = "agent";
        text = `新会话 ${clip(data.title ?? "未命名", 32)}${data.provider ? ` · ${clip(data.provider, 16)}` : ""}`;
        break;
      case "turn.finished":
        kind = "turn";
        text =
          data.outcome === "failed"
            ? `运行失败 · ${clip(data.error ?? "未知错误", 70)}`
            : `完成一轮${who ? ` · ${who}` : data.provider ? ` · ${clip(data.provider, 16)}` : ""}`;
        break;
      case "job.started":
        kind = "job";
        text = `任务启动 · ${clip(data.title ?? data.id, 60)}`;
        break;
      case "job.finished":
        kind = "job";
        text = `${data.status === "ok" ? "任务完成" : "任务失败"} · ${clip(data.id, 24)}`;
        break;
      case "tool.run":
        kind = "tool";
        text = `命令 ${clip(data.command, 50)} · exit ${String(data.exitCode)}${data.timedOut ? "（超时）" : ""}`;
        break;
      case "workspace.created":
        kind = "workspace";
        text = `新工作区 ${workspaceLabel(data)}`;
        break;
      case "permission.requested":
        kind = "permission";
        text = "请求权限";
        break;
      case "relay.started":
        kind = "relay";
        text = `接力启动 · ${clip(data.from ?? data.provider ?? "?", 12)} → 换供应商接手`;
        break;
      case "relay.done":
        kind = "relay";
        text = `已接力 → ${clip(data.provider ?? "?", 16)}/${clip(data.model ?? "?", 20)}${data.relayAgentId ? ` · ${clip(String(data.relayAgentId), 8)}` : ""}`;
        break;
      case "relay.failed":
        kind = "relay";
        text = `接力失败 · ${clip(data.provider ?? "?", 16)} ${clip(data.error ?? "", 60)}`;
        break;
      case "relay.exhausted":
        kind = "relay";
        text = `候选都不可用，放弃接力（试过 ${Array.isArray(data.tried) ? data.tried.map(String).join(",") : "?"}）`;
        break;
      case "relay.skipped":
        kind = "relay";
        text = `跳过接力 · ${clip(data.reason ?? "", 50)}`;
        break;
      case "relay.dry-run":
        kind = "relay";
        text = "接力空跑（dryRun，未创建会话）";
        break;
      case "agent.closed":
        kind = "agent";
        text = `会话关闭${who ? ` · ${who}` : ""}`;
        break;
      case "task.message":
        kind = "message";
        text = `留言 → ${clip(data.id, 16)}：${clip(data.text, 60)}`;
        break;
      case "question.asked":
        kind = "permission";
        text = `agent 提问待答${who ? ` · ${who}` : ""}：${clip(data.question, 60)}`;
        break;
      case "question.answered":
        kind = "permission";
        text = `已回答提问${who ? ` · ${who}` : ""}：${clip(data.answer, 50)}`;
        break;
      case "question.timeout":
      case "question.dismissed":
        kind = "permission";
        text = `${event.type === "question.timeout" ? "提问超时无人答" : "提问被忽略"}${who ? ` · ${who}` : ""}：${clip(data.question, 50)}`;
        break;
      case "permit.decided":
        kind = "permission";
        text = `${data.decision === "allow" ? "面板已批准" : "面板已拒绝"} ${clip(String(data.requestId ?? "").slice(0, 8), 12)}${who ? ` · ${who}` : ""}${data.note ? ` · ${clip(data.note, 40)}` : ""}`;
        break;
      case "goal.over_limit":
        kind = "task";
        text = `目标已到轮次预算${who ? ` · ${who}` : ""}：${String(data.turnsUsed)}/${String(data.maxTurns)} 轮`;
        break;
      case "scheduler.skip_memory":
        kind = "memory";
        text = `内存门闸拦下派发 · ${clip(data.reason ?? "", 60)}${Array.isArray(data.ready) ? `（就绪 ${data.ready.length}）` : ""}`;
        break;
      case "task.review_ready":
        kind = "task";
        text = `可交付 · ${clip(data.id, 16)}${data.pr ? ` · ${clip(data.pr, 40)}` : ""}`;
        break;
      case "task.delivered":
        kind = "task";
        text = `已交付 · ${clip(data.id, 16)}`;
        break;
      default:
        continue;
    }
    feed.push({
      ts: event.ts,
      kind,
      text,
      count: 1,
      ...(typeof data.agentId === "string"
        ? { agentId: data.agentId }
        : typeof data.relayAgentId === "string"
          ? { agentId: data.relayAgentId }
          : typeof data.id === "string" && taskAgent.get(data.id)
            ? { agentId: taskAgent.get(data.id) as string }
            : {}),
    });
  }

  // 从新到旧，同名事件合并成一条（连跑 33 轮对话只占一行，时间取最近一次）
  const merged = new Map<string, Activity>();
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const item = feed[index];
    // 会话不同就不合并：文案相同的两条活动，点进去是两个不同会话
    const key = `${item.kind}\u0000${item.agentId ?? ""}\u0000${item.text}`;
    const seen = merged.get(key);
    if (seen) {
      seen.count += 1;
      continue;
    }
    merged.set(key, { ...item });
  }
  return [...merged.values()].slice(0, limit);
}
