import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendEvent, blockedDeps, projectTasks, workflowRoot, type Task } from "./store";
import { getCachedMemory, memoryGate, readMemoryConfig } from "./memory.mjs";

/**
 * 任务调度器：让任务板从"手工记事板"变成会安排、会兜底的系统。
 * 三件事：回收过期租约 / 重排失败派发 / 按依赖+优先级自动派发。
 * 安全默认：dryRun=true + autoDispatch=false，只写 scheduler.* 事件观察，不真动会话。
 *
 * 依赖注入 dispatchFn，避免与 index.server.ts 循环依赖。
 */

const configPath = join(workflowRoot, "scheduler.json");

export interface SchedulerConfig {
  enabled: boolean;
  /** 只写 dry-run 事件、不真实回收/派发 */
  dryRun: boolean;
  /** 是否允许自动创建新会话派发（false 时只回收/重排，不自动开工） */
  autoDispatch: boolean;
  /** 认领/派发后多久没进展算过期 */
  leaseMs: number;
  /** 回收时若 agent lastStatus=running 则跳过（fail-open，绝不误杀干活的会话） */
  maxAttempts: number;
  pollMs: number;
  maxConcurrent: number;
}

export const defaultSchedulerConfig: SchedulerConfig = {
  enabled: true,
  dryRun: true,
  autoDispatch: false,
  leaseMs: 30 * 60 * 1000,
  maxAttempts: 3,
  pollMs: 30 * 1000,
  maxConcurrent: 2,
};

export function readSchedulerConfig(): SchedulerConfig {
  try {
    if (!existsSync(configPath)) return { ...defaultSchedulerConfig };
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<SchedulerConfig>;
    return { ...defaultSchedulerConfig, ...raw };
  } catch {
    return { ...defaultSchedulerConfig };
  }
}

export function writeSchedulerConfig(patch: Partial<SchedulerConfig>): SchedulerConfig {
  const next = { ...readSchedulerConfig(), ...patch };
  mkdirSync(workflowRoot, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

/** 复用 relay.ts readAgentState 的已验证读法：lastStatus 只用于证伪"停摆"，running=还在干活。 */
function agentLastStatus(agentId: string | undefined): string | null {
  if (!agentId) return null;
  try {
    const root = join(homedir(), ".paseo", "agents");
    for (const sub of readdirSync(root)) {
      const path = join(root, sub, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const meta = JSON.parse(readFileSync(path, "utf8")) as { lastStatus?: string };
      return typeof meta.lastStatus === "string" ? meta.lastStatus : null;
    }
  } catch {
    // 读不到 = 状态未知，按 fail-open 处理（不当作停摆）
  }
  return null;
}

/** 内存去重：同一 id 高频 tick 不重复处理；进程重启即清空，靠事件日志恢复真状态。 */
const inFlight = new Set<string>();

export interface TickResult {
  recovered: string[];
  blocked: string[];
  requeued: string[];
  dispatched: string[];
  ready: string[];
  dryRun: boolean;
}

/**
 * 一次调度：回收过期租约 → 重排失败派发 → 就绪任务按优先级派发。
 * @param dispatchFn 真实派发函数，返回 {ok,message}；dryRun/autoDispatch=false 时不会被调用
 */
export function tickScheduler(
  paseo: unknown,
  dispatchFn: (id: string, paseo: unknown) => { ok: boolean; message: string },
  now = Date.now(),
): TickResult {
  const result: TickResult = { recovered: [], blocked: [], requeued: [], dispatched: [], ready: [], dryRun: false };
  const cfg = readSchedulerConfig();
  if (!cfg.enabled) return result;
  result.dryRun = cfg.dryRun;

  const tasks = projectTasks();
  const byId = new Map(tasks.map((t) => [t.id, t]));

  // ① 回收过期租约：doing 且 leaseUntil 已过；agent 仍 running 则跳过（fail-open）
  for (const task of tasks) {
    if (task.status !== "doing" || !task.leaseUntil) continue;
    const expiredAt = Date.parse(task.leaseUntil);
    if (!Number.isFinite(expiredAt) || expiredAt > now) continue;
    const status = agentLastStatus(task.dispatchedAgentId);
    if (status === "running") {
      appendEvent("scheduler.skip_running", { id: task.id, agentId: task.dispatchedAgentId, reason: "会话仍在运行，不回收" }, "plugin:scheduler");
      continue;
    }
    if (cfg.dryRun) {
      appendEvent("scheduler.dry-run", { action: "lease_expired", id: task.id, reason: "租约过期，dryRun 未回收" }, "plugin:scheduler");
      continue;
    }
    appendEvent("task.lease_expired", { id: task.id, reason: "租约过期且会话已停摆", attempts: task.attempts + 1 }, "plugin:scheduler");
    result.recovered.push(task.id);
    // 超上限转 blocked，不再自动重排
    if (task.attempts + 1 >= cfg.maxAttempts) {
      appendEvent("task.blocked", { id: task.id, reason: `重排已达上限 ${cfg.maxAttempts}，需人工介入` }, "plugin:scheduler");
      result.blocked.push(task.id);
    }
  }

  // ② 重排失败派发：note 标记"派发失败"且仍 open 的任务，显式记 requeued（attempts++）
  //    重新投影后它们仍是 open，会被 ③ 统一纳入派发候选。
  for (const task of tasks) {
    if (task.status !== "open" || !task.note?.includes("派发失败")) continue;
    if (inFlight.has(task.id)) continue;
    if (cfg.dryRun) {
      appendEvent("scheduler.dry-run", { action: "requeue", id: task.id, reason: "派发失败，dryRun 未重排" }, "plugin:scheduler");
      continue;
    }
    appendEvent("task.requeued", { id: task.id, reason: task.note, attempts: task.attempts + 1 }, "plugin:scheduler");
    inFlight.add(task.id);
    result.requeued.push(task.id);
  }

  // ③ 就绪任务：open + 依赖全满足 + 无活跃派发 + attempts 未超限，按 (-priority, createdAt) 排序
  const refreshed = projectTasks(); // 回收/重排后的最新状态
  const ready = refreshed
    .filter((t) => t.status === "open" && blockedDeps(t, refreshed).length === 0)
    .filter((t) => t.attempts < cfg.maxAttempts)
    .filter((t) => !t.dispatchedAgentId)
    .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
  result.ready = ready.map((t) => t.id);

  if (!cfg.autoDispatch) {
    // 默认只报告就绪，不开工
    return result;
  }

  // 内存软门闸：high 压力时整批就绪不派发，只记事件；无快照 fail-open（见 memory.mjs）
  const gate = memoryGate(readMemoryConfig(), getCachedMemory());
  if (!gate.allow) {
    appendEvent("scheduler.skip_memory", { ready: result.ready, reason: gate.reason }, "plugin:scheduler");
    return result;
  }

  const doingCount = refreshed.filter((t) => t.status === "doing").length;
  let slots = Math.max(0, cfg.maxConcurrent - doingCount);
  for (const task of ready) {
    if (slots <= 0) break;
    if (inFlight.has(task.id)) continue;
    if (cfg.dryRun) {
      appendEvent("scheduler.dry-run", { action: "dispatch", id: task.id, reason: "就绪，dryRun 未派发" }, "plugin:scheduler");
      continue;
    }
    inFlight.add(task.id);
    try {
      const outcome = dispatchFn(task.id, paseo);
      if (outcome.ok) {
        result.dispatched.push(task.id);
        slots -= 1;
      } else {
        appendEvent("task.dispatch_failed", { id: task.id, error: outcome.message }, "plugin:scheduler");
      }
    } finally {
      inFlight.delete(task.id);
    }
  }
  return result;
}

/** agent.close.after 调用：该 agent 是某任务的派发会话且任务仍 doing → 立即回收（防孤儿）。 */
export function onAgentClosed(agentId: string): void {
  const cfg = readSchedulerConfig();
  if (!cfg.enabled) return;
  const tasks = projectTasks();
  const orphan = tasks.find((t) => t.dispatchedAgentId === agentId && t.status === "doing");
  if (!orphan) return;
  if (cfg.dryRun) {
    appendEvent("scheduler.dry-run", { action: "agent_closed", id: orphan.id, agentId, reason: "派发会话关闭，dryRun 未回收" }, "plugin:scheduler");
    return;
  }
  appendEvent("task.lease_expired", { id: orphan.id, reason: "派发会话已关闭", attempts: orphan.attempts + 1 }, "plugin:scheduler");
}

/**
 * 会话→任务双向同步：读 Paseo 原生字段（不自建基线），把派发出去的会话状态回写到任务。
 * - attentionReason=permission / requiresAttention → task.needs_input
 * - 注意力解除 → task.input_resolved
 * - lastUsage → task.usage（累加 input/output/cost，原生字段，不自己算钱）
 * 只在状态/用量变化时才写事件，避免每轮重复刷日志。
 */
export function syncTaskFromAgent(agentId: string, paseo: unknown): void {
  const cfg = readSchedulerConfig();
  if (!cfg.enabled) return;
  const tasks = projectTasks();
  const task = tasks.find((t) => t.dispatchedAgentId === agentId && (t.status === "doing" || t.status === "needs_input"));
  if (!task) return;

  let current: Record<string, unknown> | null = null;
  try {
    const handle = (paseo as { agents?: { ref?: (id: string) => { current?: () => unknown } } }).agents?.ref?.(agentId);
    current = (handle?.current?.() ?? null) as Record<string, unknown> | null;
  } catch {
    return; // 读不到快照就跳过，不误判
  }
  if (!current) return;

  const attentionReason = current.attentionReason as string | null | undefined;
  const requiresAttention = current.requiresAttention === true;
  const needsInput = requiresAttention && (attentionReason === "permission" || attentionReason === "finished");

  if (needsInput && task.status !== "needs_input") {
    appendEvent("task.needs_input", { id: task.id, agentId, reason: attentionReason ?? "requiresAttention" }, "plugin:sync");
  } else if (!needsInput && task.status === "needs_input") {
    appendEvent("task.input_resolved", { id: task.id, agentId }, "plugin:sync");
  }

  const usage = current.lastUsage as { inputTokens?: number; outputTokens?: number; totalCostUsd?: number } | null | undefined;
  if (usage && (usage.inputTokens || usage.outputTokens || usage.totalCostUsd)) {
    const last = task.usage ?? { input: 0, output: 0, cost: 0 };
    const input = usage.inputTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    const cost = usage.totalCostUsd ?? 0;
    // 只在累计值与当前不同（增量）时写：快照是累计量，用差值避免重复累加
    if (input > last.input || output > last.output || cost > last.cost) {
      appendEvent(
        "task.usage",
        { id: task.id, input: input - last.input, output: output - last.output, cost: cost - last.cost },
        "plugin:sync",
      );
    }
  }
}

/**
 * 完成解锁：某任务 done/dropped 后，把依赖已全部满足的下游任务从 blocked 放回 open。
 * 只解锁"因前置未完成而 blocked"的任务（blockedReason 含"前置"），不碰人工阻塞。
 */
export function unlockDependents(doneId: string): string[] {
  const cfg = readSchedulerConfig();
  if (!cfg.enabled) return [];
  const tasks = projectTasks();
  const unlocked: string[] = [];
  for (const task of tasks) {
    if (task.status !== "blocked") continue;
    // 只解锁依赖门闸造成的阻塞；人工 blocked 不动
    if (task.blockedReason && !task.blockedReason.includes("前置")) continue;
    if (blockedDeps(task, tasks).length > 0) continue;
    if (cfg.dryRun) {
      appendEvent("scheduler.dry-run", { action: "unlock", id: task.id, reason: `前置 ${doneId} 已完成，dryRun 未解锁` }, "plugin:scheduler");
      continue;
    }
    appendEvent("task.updated", { id: task.id, status: "open", clearBlockedReason: true }, "plugin:scheduler");
    unlocked.push(task.id);
  }
  return unlocked;
}

export function disposeScheduler(): void {
  inFlight.clear();
}

/** UI/CLI 用：当前调度状态。 */
export function getSchedulerStatus(): SchedulerConfig & { pending: string[]; doing: number } {
  const cfg = readSchedulerConfig();
  const tasks = projectTasks();
  return {
    ...cfg,
    pending: tasks.filter((t) => t.status === "open" && blockedDeps(t, tasks).length === 0).map((t) => t.id),
    doing: tasks.filter((t) => t.status === "doing").length,
  };
}
