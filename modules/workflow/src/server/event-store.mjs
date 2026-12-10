/**
 * 事件日志快照层（server-only）。
 *
 * 唯一真源仍是 ~/.paseo/workflow/events.jsonl（追加式）；本模块只做两件事：
 * 1. 把「全量读 + 全量折叠」改成「最近快照 + 尾部增量」；
 * 2. 把任务折叠逻辑收成一份，server/store.ts 与 bin/wf.mjs 共用，避免两处漂移。
 *
 * 约束：shared/ 会被打进插件客户端 bundle，不能 import node:fs，所以本文件放 server/。
 */
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { normalizeTask } from "./compat.mjs";

export const EVENTS_FILE = "events.jsonl";
export const SNAPSHOT_DIR = "snapshots";
export const SNAPSHOT_FILE = "events.snapshot.json";
export const PENDING_ARCHIVE = "archive.pending.json";
export const LOCK_FILE = "events.lock";

/** 快照保留的最近事件条数：活动流/幂等检查只需要最近窗口，历史审计走 events.jsonl / archive。 */
export const RECENT_LIMIT = 5000;
/** 尾部累计到这么多事件就物化一次快照。 */
export const SNAPSHOT_EVERY_EVENTS = 500;
/** 或者尾部累计到这么大字节就物化一次。 */
export const SNAPSHOT_EVERY_BYTES = 256 * 1024;

const SNAPSHOT_VERSION = 1;

let cache = null;

export function resetEventCache() {
  cache = null;
}

export function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function paths(root) {
  return {
    events: join(root, EVENTS_FILE),
    snapshotDir: join(root, SNAPSHOT_DIR),
    snapshot: join(root, SNAPSHOT_DIR, SNAPSHOT_FILE),
    pending: join(root, SNAPSHOT_DIR, PENDING_ARCHIVE),
    lock: join(root, LOCK_FILE),
  };
}

function statSafe(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/* ------------------------------------------------------------------ */
/* 任务折叠：唯一一份实现                                             */
/* ------------------------------------------------------------------ */

export function createTaskState() {
  return new Map();
}

/**
 * 把一条事件折叠进任务 Map（原地修改）。
 * 与旧 server/store.ts 的 projectTasks 行为保持一致；wf.mjs 不再另写一份。
 */
export function applyTaskEvent(tasks, event) {
  const data = event && typeof event.data === "object" && event.data ? event.data : {};
  const id = typeof data.id === "string" ? data.id : undefined;
  if (!id) return;

  if (event.type === "task.created") {
    tasks.set(id, {
      id,
      title: String(data.title ?? "(未命名)"),
      goal: data.goal ? String(data.goal) : undefined,
      owner: data.owner ? String(data.owner) : undefined,
      status: "open",
      deps: Array.isArray(data.deps) ? data.deps.map(String) : [],
      workspaceId: data.workspaceId ? String(data.workspaceId) : undefined,
      routing: data.routing && typeof data.routing === "object" ? data.routing : undefined,
      priority: typeof data.priority === "number" ? data.priority : 0,
      attempts: 0,
      createdAt: event.ts,
      updatedAt: event.ts,
    });
    return;
  }

  const task = tasks.get(id);
  if (!task) return;

  if (event.type === "task.claimed") {
    task.owner = String(data.owner ?? task.owner ?? "");
    task.status = "doing";
    if (typeof data.leaseUntil === "string") task.leaseUntil = data.leaseUntil;
    if (typeof data.agentId === "string" && !task.dispatchedAgentId) task.dispatchedAgentId = data.agentId;
  } else if (event.type === "task.updated") {
    if (typeof data.status === "string") task.status = data.status;
    if (typeof data.note === "string") task.note = data.note;
    if (typeof data.owner === "string") task.owner = data.owner;
    if (typeof data.blockedReason === "string") task.blockedReason = data.blockedReason;
    else if (data.clearBlockedReason === true) task.blockedReason = undefined;
    if (data.status === "open") {
      task.reviewReady = false;
      task.delivered = false;
    }
  } else if (event.type === "task.done") {
    task.status = "done";
    task.leaseUntil = undefined;
    if (typeof data.receipt === "string") task.receipt = data.receipt;
    if (typeof data.evidence === "string") task.evidence = data.evidence;
    if (typeof data.pr === "string") task.pr = data.pr;
    if (typeof data.agentId === "string" && !task.dispatchedAgentId) task.dispatchedAgentId = data.agentId;
    if (task.evidence && task.evidence.trim()) task.reviewReady = true;
  } else if (event.type === "task.review_ready") {
    task.reviewReady = true;
    task.delivered = false;
    if (typeof data.evidence === "string") task.evidence = data.evidence;
    if (typeof data.pr === "string") task.pr = data.pr;
    if (typeof data.agentId === "string" && !task.dispatchedAgentId) task.dispatchedAgentId = data.agentId;
  } else if (event.type === "task.delivered") {
    task.delivered = true;
    task.reviewReady = false;
    if (typeof data.pr === "string") task.pr = data.pr;
  } else if (event.type === "task.message") {
    const msg = {
      // 事件正常都带 msgId；缺失时用确定性回退，避免快照重放生成不同 id
      msgId: typeof data.msgId === "string" ? data.msgId : `m-${event.ts}-${(task.messages ?? []).length}`,
      ts: event.ts,
      from: typeof data.from === "string" ? data.from : event.actor,
      text: String(data.text ?? ""),
      deliveredTo: [],
    };
    task.messages = [...(task.messages ?? []), msg].slice(-50);
  } else if (event.type === "task.message_delivered") {
    const agentId = typeof data.agentId === "string" ? data.agentId : "";
    const ids = Array.isArray(data.msgIds) ? data.msgIds.map(String) : [];
    if (agentId && task.messages) {
      for (const msg of task.messages) {
        if (ids.includes(msg.msgId) && !msg.deliveredTo.includes(agentId)) msg.deliveredTo.push(agentId);
      }
    }
  } else if (event.type === "task.dropped") {
    task.status = "dropped";
    if (typeof data.reason === "string") task.note = data.reason;
  } else if (event.type === "task.dispatched") {
    if (typeof data.agentId === "string") task.dispatchedAgentId = data.agentId;
    task.status = "doing";
    if (typeof data.leaseUntil === "string") task.leaseUntil = data.leaseUntil;
    if (typeof data.provider === "string") task.note = `已派发 ${data.provider}/${String(data.model ?? "?")}`;
  } else if (event.type === "task.dispatch_failed") {
    if (typeof data.error === "string") task.note = `派发失败：${data.error}`;
  } else if (event.type === "task.priority_set") {
    if (typeof data.priority === "number") task.priority = data.priority;
  } else if (event.type === "task.lease_expired" || event.type === "task.requeued") {
    task.status = "open";
    task.attempts += 1;
    task.leaseUntil = undefined;
    task.dispatchedAgentId = undefined;
    task.blockedReason = typeof data.reason === "string" ? data.reason : undefined;
    if (typeof data.attempts === "number") task.attempts = data.attempts;
  } else if (event.type === "task.blocked") {
    task.status = "blocked";
    task.leaseUntil = undefined;
    if (typeof data.reason === "string") task.blockedReason = data.reason;
  } else if (event.type === "task.needs_input") {
    task.status = "needs_input";
    task.needsInput = true;
    if (typeof data.reason === "string") task.note = `等我确认：${data.reason}`;
  } else if (event.type === "task.input_resolved") {
    task.status = "doing";
    task.needsInput = false;
  } else if (event.type === "task.usage") {
    const usage = task.usage ?? { input: 0, output: 0, cost: 0 };
    if (typeof data.input === "number") usage.input += data.input;
    if (typeof data.output === "number") usage.output += data.output;
    if (typeof data.cost === "number") usage.cost += data.cost;
    task.usage = usage;
  } else {
    return;
  }

  task.updatedAt = event.ts;
}

export function projectTasksFromState(tasks) {
  return [...tasks.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

export function projectTasksFromEvents(events) {
  const tasks = createTaskState();
  for (const event of events) applyTaskEvent(tasks, event);
  return projectTasksFromState(tasks);
}

/* ------------------------------------------------------------------ */
/* 读取：快照 + 增量                                                  */
/* ------------------------------------------------------------------ */

function readSnapshot(root) {
  const path = paths(root).snapshot;
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || parsed.version !== SNAPSHOT_VERSION) return null;
    if (!Array.isArray(parsed.tasks) || !Array.isArray(parsed.recentEvents)) return null;
    if (typeof parsed.throughOffset !== "number" || typeof parsed.throughLine !== "number") return null;
    return {
      version: parsed.version,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      throughOffset: parsed.throughOffset,
      throughLine: parsed.throughLine,
      archivedTo: typeof parsed.archivedTo === "string" ? parsed.archivedTo : undefined,
      // 兼容层：旧快照可能缺 status/deps/priority 等字段，读入时补齐，避免下游 undefined 崩。
      tasks: parsed.tasks
        .map((raw) => normalizeTask(raw).task)
        .filter((task) => Boolean(task)),
      lastTurnTimes: parsed.lastTurnTimes && typeof parsed.lastTurnTimes === "object" ? parsed.lastTurnTimes : {},
      recentEvents: parsed.recentEvents,
    };
  } catch {
    return null;
  }
}

/**
 * 从 byte offset 读完整行；最后一行没有换行时留到下次（半行不解析）。
 */
function readTail(eventsPath, offset) {
  const stat = statSafe(eventsPath);
  if (!stat) return { events: [], nextOffset: 0, lineCount: 0, bytes: 0, invalid: false };
  const size = stat.size;
  if (offset > size) return { events: [], nextOffset: 0, lineCount: 0, bytes: 0, invalid: true };
  if (offset === size) return { events: [], nextOffset: size, lineCount: 0, bytes: 0, invalid: false };

  const length = size - offset;
  const buffer = Buffer.alloc(length);
  const fd = openSync(eventsPath, "r");
  try {
    readSync(fd, buffer, 0, length, offset);
  } finally {
    closeSync(fd);
  }
  const text = buffer.toString("utf8");
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline < 0) {
    return { events: [], nextOffset: offset, lineCount: 0, bytes: 0, invalid: false };
  }
  const complete = text.slice(0, lastNewline + 1);
  const lines = complete.split("\n").slice(0, -1);
  const events = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // 半行/坏行跳过；事件日志允许丢尾不丢头
    }
  }
  const bytes = Buffer.byteLength(complete, "utf8");
  return { events, nextOffset: offset + bytes, lineCount: lines.length, bytes, invalid: false };
}

export function readAllEvents(root) {
  const eventsPath = paths(root).events;
  if (!existsSync(eventsPath)) return [];
  const lines = readFileSync(eventsPath, "utf8").split("\n");
  const events = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // 坏行跳过
    }
  }
  return events;
}

function updateLastTurnTimes(map, event) {
  if (event.type !== "turn.finished" && event.type !== "agent.created") return;
  const agentId = event && event.data && typeof event.data.agentId === "string" ? event.data.agentId : "";
  if (!agentId) return;
  const ms = Date.parse(event.ts);
  if (!Number.isFinite(ms)) return;
  if (ms > (map[agentId] ?? 0)) map[agentId] = ms;
}

function writeSnapshot(root, state, overrides = {}) {
  const p = paths(root);
  mkdirSync(p.snapshotDir, { recursive: true });
  const snapshot = {
    version: SNAPSHOT_VERSION,
    createdAt: new Date().toISOString(),
    throughOffset: overrides.throughOffset ?? state.throughOffset,
    throughLine: overrides.throughLine ?? state.throughLine,
    archivedTo: overrides.archivedTo ?? state.snapshot?.archivedTo,
    tasks: state.tasks,
    lastTurnTimes: state.lastTurnTimes,
    recentEvents: state.events.slice(-RECENT_LIMIT),
  };
  const tmp = join(p.snapshotDir, `${SNAPSHOT_FILE}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(snapshot)}\n`, "utf8");
  try {
    renameSync(tmp, p.snapshot);
  } catch {
    // Windows 上目标已存在时 rename 可能失败：退化为覆盖写
    copyFileSync(tmp, p.snapshot);
    try {
      unlinkSync(tmp);
    } catch {
      // 残留 tmp 不影响读取
    }
  }
  return snapshot;
}

/** 从原始日志全量重建快照；手动归档/自检用，正常读取走 loadEventState。 */
export function buildSnapshot(root) {
  const eventsPath = paths(root).events;
  const tail = readTail(eventsPath, 0);
  const tasks = createTaskState();
  const lastTurnTimes = {};
  for (const event of tail.events) {
    applyTaskEvent(tasks, event);
    updateLastTurnTimes(lastTurnTimes, event);
  }
  const state = {
    tasks: projectTasksFromState(tasks),
    events: tail.events.slice(-RECENT_LIMIT),
    lastTurnTimes,
    snapshot: readSnapshot(root),
    tailEvents: tail.events,
    throughOffset: tail.nextOffset,
    throughLine: tail.lineCount,
    tailBytes: tail.bytes,
    fileSize: tail.nextOffset,
    fileMtimeMs: 0,
  };
  const snapshot = writeSnapshot(root, state);
  resetEventCache();
  return snapshot;
}

function recoverPendingArchive(root) {
  const p = paths(root);
  if (!existsSync(p.pending)) return;
  let pending = null;
  try {
    pending = JSON.parse(readFileSync(p.pending, "utf8"));
  } catch {
    pending = null;
  }
  const archive = pending && typeof pending.archive === "string" ? pending.archive : null;
  if (archive && existsSync(archive)) {
    const snapshot = readSnapshot(root);
    if (snapshot && snapshot.throughOffset > 0) {
      // 崩溃发生在写快照重置之后、截断之前：补一次重置
      writeSnapshot(root, {
        tasks: snapshot.tasks,
        events: snapshot.recentEvents,
        lastTurnTimes: snapshot.lastTurnTimes,
        snapshot,
        throughOffset: 0,
        throughLine: 0,
      }, { throughOffset: 0, throughLine: 0, archivedTo: archive });
    }
    try {
      writeFileSync(p.events, "", "utf8");
    } catch {
      // 文件不存在就不管
    }
  }
  try {
    unlinkSync(p.pending);
  } catch {
    // 忽略
  }
  resetEventCache();
}

/**
 * 读取当前事件状态：
 * - tasks：快照物化后的完整任务表（再叠加尾部事件）
 * - events：最近 RECENT_LIMIT 条（快照 recentEvents + 尾部）
 * - lastTurnTimes：agentId -> 最近 turn.finished/agent.created 的 ms
 */
export function loadEventState(root) {
  recoverPendingArchive(root);
  const p = paths(root);
  const stat = statSafe(p.events);
  const size = stat ? stat.size : 0;
  const mtimeMs = stat ? stat.mtimeMs : 0;
  if (cache && cache.root === root && cache.size === size && cache.mtimeMs === mtimeMs) return cache.state;

  let snapshot = readSnapshot(root);
  if (snapshot && snapshot.throughOffset > size) snapshot = null;

  const tasks = createTaskState();
  const lastTurnTimes = {};
  let recent = [];
  let baseOffset = 0;
  let baseLine = 0;

  if (snapshot) {
    for (const task of snapshot.tasks) if (task && typeof task.id === "string") tasks.set(task.id, task);
    Object.assign(lastTurnTimes, snapshot.lastTurnTimes);
    recent = snapshot.recentEvents.slice(-RECENT_LIMIT);
    baseOffset = snapshot.throughOffset;
    baseLine = snapshot.throughLine;
  }

  let tail = readTail(p.events, baseOffset);
  if (tail.invalid) {
    // 文件被截断/替换：忽略旧快照，从 0 重建
    snapshot = null;
    tasks.clear();
    for (const key of Object.keys(lastTurnTimes)) delete lastTurnTimes[key];
    recent = [];
    baseOffset = 0;
    baseLine = 0;
    tail = readTail(p.events, 0);
  }

  for (const event of tail.events) {
    applyTaskEvent(tasks, event);
    updateLastTurnTimes(lastTurnTimes, event);
  }

  const events = [...recent, ...tail.events].slice(-RECENT_LIMIT);
  const state = {
    tasks: projectTasksFromState(tasks),
    events,
    lastTurnTimes,
    snapshot,
    tailEvents: tail.events,
    throughOffset: tail.nextOffset,
    throughLine: baseLine + tail.lineCount,
    tailBytes: tail.bytes,
    fileSize: size,
    fileMtimeMs: mtimeMs,
  };

  const needSnapshot =
    !snapshot || tail.events.length >= SNAPSHOT_EVERY_EVENTS || tail.bytes >= SNAPSHOT_EVERY_BYTES;
  if (needSnapshot) {
    state.snapshot = writeSnapshot(root, state);
  }

  cache = { root, size, mtimeMs, state };
  return state;
}

/** 追加一行事件；若正在手动归档则短暂等待锁释放。 */
export function appendEventLine(root, event) {
  const p = paths(root);
  mkdirSync(root, { recursive: true });
  if (existsSync(p.lock)) {
    for (let i = 0; i < 100; i += 1) {
      if (!existsSync(p.lock)) break;
      sleepSync(20);
    }
  }
  appendFileSync(p.events, `${JSON.stringify(event)}\n`, "utf8");
  return event;
}

/**
 * 手动归档：把当前 events.jsonl 复制到 snapshots/archive/，写快照后清空当前日志。
 * 只建议在没有会话/任务运行的手动维护窗口执行；调用方负责先确认。
 */
export function archiveEvents(root) {
  const p = paths(root);
  if (!existsSync(p.events)) return null;
  if (existsSync(p.lock)) throw new Error("已有归档在进行中（events.lock 存在）");
  mkdirSync(p.snapshotDir, { recursive: true });
  const archiveDir = join(p.snapshotDir, "archive");
  mkdirSync(archiveDir, { recursive: true });

  const fd = openSync(p.lock, "wx");
  try {
    const snapshot = buildSnapshot(root);
    const all = readAllEvents(root);
    const stat = statSafe(p.events);
    const bytes = stat ? stat.size : 0;
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const archive = join(archiveDir, `events-${stamp}.jsonl`);
    copyFileSync(p.events, archive);
    writeFileSync(p.pending, `${JSON.stringify({ archive, createdAt: new Date().toISOString() })}\n`, "utf8");
    const archivedSnapshot = {
      version: SNAPSHOT_VERSION,
      createdAt: new Date().toISOString(),
      throughOffset: 0,
      throughLine: 0,
      archivedTo: archive,
      tasks: snapshot.tasks,
      lastTurnTimes: snapshot.lastTurnTimes,
      recentEvents: snapshot.recentEvents.slice(-RECENT_LIMIT),
    };
    writeFileSync(p.snapshot, `${JSON.stringify(archivedSnapshot)}\n`, "utf8");
    writeFileSync(p.events, "", "utf8");
    try {
      unlinkSync(p.pending);
    } catch {
      // 忽略
    }
    resetEventCache();
    const event = { ts: new Date().toISOString(), actor: "cli", type: "event.archived", data: { archive, bytes, lines: all.length } };
    appendEventLine(root, event);
    return { archive, bytes, lines: all.length };
  } finally {
    closeSync(fd);
    try {
      unlinkSync(p.lock);
    } catch {
      // 忽略
    }
  }
}
