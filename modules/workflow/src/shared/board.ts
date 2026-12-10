import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const taskStatusSchema = z.enum(["open", "doing", "blocked", "needs_input", "done", "dropped"]);

export const routingSchema = z.object({
  provider: z.string(),
  model: z.string(),
  tier: z.enum(["T0", "T1", "T2"]),
  mode: z.string(),
  reason: z.string(),
  signals: z.array(z.string()),
  balanceStale: z.boolean(),
});

export const taskViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string().optional(),
  owner: z.string().optional(),
  status: taskStatusSchema,
  deps: z.array(z.string()),
  note: z.string().optional(),
  receipt: z.string().optional(),
  ownerName: z.string().optional(),
  routing: routingSchema.optional(),
  dispatchedAgentId: z.string().optional(),
  /** 会话投影的 agent id：客户端深链接 navigation.openAgent 用 */
  agentId: z.string().optional(),
  /** 所属工作区 id：客户端按工作区分门别类用 */
  workspaceId: z.string().optional(),
  /** 调度字段 */
  priority: z.number().optional(),
  leaseUntil: z.string().optional(),
  attempts: z.number().optional(),
  blockedReason: z.string().optional(),
  needsInput: z.boolean().optional(),
  usage: z.object({ input: z.number(), output: z.number(), cost: z.number() }).optional(),
  /** 可交付 / 已交付 / 验证证据 / PR */
  reviewReady: z.boolean().optional(),
  delivered: z.boolean().optional(),
  evidence: z.string().optional(),
  pr: z.string().optional(),
  /** agent 间留言（最近若干条） */
  messages: z
    .array(z.object({ msgId: z.string(), ts: z.string(), from: z.string(), text: z.string(), deliveredTo: z.array(z.string()) }))
    .optional(),
  updatedAt: z.string(),
  /** task = 人工登记的待办；session = 由真实会话自动投影 */
  source: z.enum(["task", "session"]),
});

/** 工作线：按 deps 连通分量聚合，根=主线、下游=支线。 */
export const worklineSchema = z.object({
  id: z.string(),
  title: z.string(),
  rootId: z.string(),
  state: z.enum(["open", "doing", "blocked", "needs_input", "done"]),
  total: z.number(),
  done: z.number(),
  counts: z.object({
    open: z.number(),
    doing: z.number(),
    blocked: z.number(),
    needs_input: z.number(),
    done: z.number(),
  }),
  cost: z.number(),
  reviewReady: z.number(),
  updatedAt: z.string(),
  /** 线内已派发任务的会话：客户端深链接 navigation.openAgent 用 */
  agentId: z.string().optional(),
  tasks: z.array(
    z.object({ id: z.string(), title: z.string(), status: taskStatusSchema, depth: z.number(), reviewReady: z.boolean() }),
  ),
});

/** 最近活动：直接从事件日志投影，不用人工登记，任务板不会空着。 */
export const activityViewSchema = z.object({
  ts: z.string(),
  kind: z.enum(["agent", "turn", "job", "tool", "workspace", "permission", "relay", "task", "message", "memory"]),
  text: z.string(),
  count: z.number(),
  /** 事件关联的会话（能解析到就带上）：客户端深链接 navigation.openAgent 用 */
  agentId: z.string().optional(),
});

/** 内存快照：任务板内部扩展，可见性 + 调度软门闸的数据源（server/memory.mjs）。 */
export const memoryViewSchema = z.object({
  ts: z.string(),
  source: z.enum(["cim", "os", "os-only"]),
  physical: z.object({ totalGB: z.number(), freeGB: z.number(), usedPct: z.number() }),
  commit: z
    .object({ limitGB: z.number(), freeGB: z.number(), usedGB: z.number(), usedPct: z.number() })
    .nullable(),
  pressure: z.enum(["ok", "warn", "high", "unknown"]),
  top: z.array(z.object({ name: z.string(), count: z.number(), privMB: z.number(), wsMB: z.number() })),
  attribution: z.literal("process-name"),
  gateEnabled: z.boolean(),
  error: z.string().optional(),
});

export const boardRpc = defineRpc({
  name: "board.list",
  input: z.object({}),
  output: z.object({
    tasks: z.array(taskViewSchema),
    activity: z.array(activityViewSchema),
    lines: z.array(worklineSchema),
    memory: memoryViewSchema.nullable(),
  }),
});

/** 任务板上的手工操作：create/claim/done/reopen 只作用于人工登记的任务（source = task）。 */
export const boardActRpc = defineRpc({
  name: "board.act",
  input: z.object({
    /** create 时不需要 */
    id: z.string().optional(),
    action: z.enum(["create", "claim", "done", "reopen", "dispatch", "review_ready", "delivered", "message"]),
    receipt: z.string().optional(),
    title: z.string().optional(),
    goal: z.string().optional(),
    deps: z.array(z.string()).optional(),
    /** create 时指定优先级（越大越先派），缺省 0 */
    priority: z.number().optional(),
    /** dispatch 时指定新会话的工作目录，缺省用 homedir() */
    cwd: z.string().optional(),
    /** done/review_ready 时的验证证据与 PR；message 时的留言正文 */
    evidence: z.string().optional(),
    pr: z.string().optional(),
    text: z.string().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string(), id: z.string().optional() }),
});

/** 接力状态：读 relay.json + relay.jsonl 的最近一次结果，供 UI 显示。 */
export const relayStatusRpc = defineRpc({
  name: "relay.status",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(),
    dryRun: z.boolean(),
    modeId: z.string(),
    candidates: z.array(z.object({ provider: z.string(), model: z.string(), mode: z.string().optional() })),
    totalRelays: z.number(),
    lastRelay: z
      .object({
        ts: z.string(),
        kind: z.enum(["failed", "silent"]),
        fromProvider: z.string(),
        provider: z.string(),
        model: z.string(),
        ok: z.boolean(),
        relayAgentId: z.string().nullable(),
      })
      .nullable(),
  }),
});

/** 接力开关：热改 relay.json 的 enabled / dryRun（不碰候选与冷却，改完即时生效）。 */
export const relaySetRpc = defineRpc({
  name: "relay.set",
  input: z.object({
    enabled: z.boolean().optional(),
    dryRun: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** 调度器状态：读 scheduler.json + 当前就绪/进行中任务数。 */
export const schedulerStatusRpc = defineRpc({
  name: "scheduler.status",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(),
    dryRun: z.boolean(),
    autoDispatch: z.boolean(),
    leaseMs: z.number(),
    maxAttempts: z.number(),
    pollMs: z.number(),
    maxConcurrent: z.number(),
    pending: z.array(z.string()),
    doing: z.number(),
  }),
});

/** 调度器开关：热改 scheduler.json 的 enabled/dryRun/autoDispatch，改完下一次 tick 生效。 */
export const schedulerSetRpc = defineRpc({
  name: "scheduler.set",
  input: z.object({
    enabled: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    autoDispatch: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** 内存门闸开关与阈值：热改 memory.json，下一次刷新/派发判定生效。 */
export const memorySetRpc = defineRpc({
  name: "memory.set",
  input: z.object({
    gateEnabled: z.boolean().optional(),
    warnCommitPct: z.number().optional(),
    highCommitPct: z.number().optional(),
    warnPhysPct: z.number().optional(),
    highPhysPct: z.number().optional(),
    refreshMs: z.number().optional(),
    topN: z.number().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
