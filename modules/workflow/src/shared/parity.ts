import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { actionKindSchema } from "./actions";

export const attentionViewSchema = z.object({
  agentId: z.string(),
  key: z.string(),
  status: z.enum(["unseen", "seen", "cleared"]),
  active: z.boolean(),
  turnId: z.string().optional(),
  reason: z.string().optional(),
  title: z.string().optional(),
  provider: z.string().optional(),
  enteredAt: z.string(),
  seenAt: z.string().optional(),
  clearedAt: z.string().optional(),
  updatedAt: z.string(),
});

export const attentionObserveRpc = defineRpc({
  name: "attention.observe",
  input: z.object({
    agentId: z.string().min(1),
    active: z.boolean(),
    turnId: z.string().optional(),
    reason: z.string().optional(),
    timestamp: z.string().optional(),
    title: z.string().optional(),
    provider: z.string().optional(),
  }),
  output: z.object({ attention: attentionViewSchema.nullable(), shouldNotify: z.boolean() }),
});

export const attentionSeenRpc = defineRpc({
  name: "attention.seen",
  input: z.object({ agentId: z.string().min(1), key: z.string().min(1) }),
  output: z.object({ ok: z.boolean(), message: z.string(), attention: attentionViewSchema.nullable() }),
});

/** 对齐 Qoder 桌面端 AskUserQuestion 的字段：question / header / options(label+description) / multiSelect。 */
export const questionOptionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
});

export const questionViewSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  provider: z.string(),
  agentTitle: z.string().optional(),
  question: z.string(),
  header: z.string().optional(),
  options: z.array(questionOptionSchema),
  multiSelect: z.boolean(),
  picked: z.array(z.string()).default([]),
  askedAt: z.string(),
  deadlineAt: z.string(),
  secondsLeft: z.number(),
});

export const questionAnswerViewSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  question: z.string(),
  answer: z.string(),
  kind: z.enum(["answered", "timeout", "dismissed", "expired"]),
  ts: z.string(),
});

export const askListRpc = defineRpc({
  name: "ask.list",
  input: z.object({}),
  output: z.object({
    questions: z.array(questionViewSchema),
    history: z.array(questionAnswerViewSchema),
  }),
});

export const askAnswerRpc = defineRpc({
  name: "ask.answer",
  input: z.object({
    id: z.string(),
    /** 点选项时传 label，自由输入时传 text */
    label: z.string().optional(),
    text: z.string().optional(),
    /** 多选：把多次点选拼成一条回答 */
    append: z.boolean().optional(),
    dismiss: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string(), picked: z.array(z.string()).default([]) }),
});

/** 目标与预算：字段名照抄 Qoder goal_state 记录（objective/status/turnsUsed/maxTurns/timeUsedSeconds）。 */
export const goalStatusSchema = z.enum(["active", "paused", "complete", "blocked"]);

/** 里程碑：抄 dsh-goal 的 id/title/checklist/dependsOn/verificationCommand 结构 */
export const milestoneSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "failed"]),
  dependsOn: z.array(z.string()),
  checklist: z.array(z.object({ id: z.string(), text: z.string(), done: z.boolean() })),
  verificationCommand: z.string().nullable().optional(),
  verificationError: z.string().optional(),
  completedAt: z.string().optional(),
  notes: z.string().optional(),
});

export const goalViewSchema = z.object({
  agentId: z.string(),
  objective: z.string(),
  status: goalStatusSchema,
  turnsUsed: z.number(),
  maxTurns: z.number().nullable(),
  timeUsedSeconds: z.number(),
  startedAt: z.string(),
  updatedAt: z.string(),
  provider: z.string().optional(),
  title: z.string().optional(),
  overLimit: z.boolean(),
  /** dsh-goal 式里程碑 + ETA（秒，null=无法估算） */
  milestones: z.array(milestoneSchema).default([]),
  etaSeconds: z.number().nullable().default(null),
  /** 目标持有者；take 可接管 */
  ownerAgentId: z.string().optional(),
  /** 伪自动驱动：每轮结束后自动发下一条继续消息，不用用户手动说话 */
  autoDrive: z.boolean().default(false),
  /** 无人值守模式：设目标时自动切权限模式，避免等拍板 */
  autoMode: z.boolean().default(false),
  originalModeId: z.string().nullable().optional(),
  unattendedModeId: z.string().nullable().optional(),
  /** 进行中的这一轮开始时间（epoch ms）；null=当前没有跑着的轮。用于把 ⏱ 从"只在轮末跳一下"变成实时 */
  runningSince: z.number().nullable().default(null),
});

export const goalListRpc = defineRpc({
  name: "goal.list",
  input: z.object({}),
  output: z.object({ goals: z.array(goalViewSchema) }),
});

export const goalSetRpc = defineRpc({
  name: "goal.set",
  input: z.object({
    agentId: z.string(),
    objective: z.string().optional(),
    status: goalStatusSchema.optional(),
    maxTurns: z.number().int().positive().nullable().optional(),
    reset: z.boolean().optional(),
    clear: z.boolean().optional().describe("清空目标进度但保留描述（Qoder /goal clear）"),
    targetAgentId: z.string().optional().describe("take 时指定源会话"),
    autoDrive: z.boolean().optional().describe("伪自动驱动开关：每轮结束后自动发继续消息"),
    autoMode: z.boolean().optional().describe("无人值守模式开关：设目标时自动切 auto/yolo，关目标时恢复"),
    notes: z.string().optional(),
    /** 里程碑操作：set 整体替换 / add 追加 / complete 完成（带验证门禁）/ check 勾选 / remove 删除 */
    milestoneOp: z.enum(["set", "add", "complete", "check", "remove"]).optional(),
    milestoneId: z.string().optional(),
    milestoneTitle: z.string().optional(),
    checklist: z.array(z.object({ text: z.string(), done: z.boolean().optional() })).optional(),
    dependsOn: z.array(z.string()).optional(),
    verificationCommand: z.string().nullable().optional(),
    checkIndex: z.number().int().optional(),
    checkDone: z.boolean().optional(),
    /** take：把目标所有权从别的会话接管到当前 agentId */
    take: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** 能力台账：对齐 Qoder 的 installed_plugins_v2 + enabledPlugins + skill-usage 三层。 */
export const capRpc = defineRpc({
  name: "cap.inspect",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({
    generatedAt: z.string(),
    plugins: z.array(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        enabled: z.boolean(),
        path: z.string(),
        source: z.string(),
        extensionPoints: z.array(z.string()),
      }),
    ),
    providers: z.array(
      z.object({
        id: z.string(),
        command: z.string(),
        model: z.string().optional(),
        mcpServers: z.array(
          z.object({
            name: z.string(),
            via: z.enum(["shim", "direct", "url", "other"]),
            target: z.string(),
          }),
        ),
        hasEnv: z.boolean(),
      }),
    ),
    skills: z.array(
      z.object({
        namespace: z.string(),
        name: z.string(),
        description: z.string(),
        root: z.string(),
        hasScripts: z.boolean(),
      }),
    ),
    usage: z.array(z.object({ key: z.string(), usageCount: z.number(), lastUsedAt: z.string().optional() })),
    drift: z.array(z.object({ level: z.enum(["warn", "info"]), text: z.string() })),
    agentSkills: z
      .object({
        agentId: z.string(),
        error: z.string().nullable(),
        commands: z.array(z.object({ name: z.string(), description: z.string().optional() })),
      })
      .nullable(),
  }),
});

/** 面板内直接批/拒 provider 权限（Qoder 的审批就在会话里发生，不用切窗口）。 */
export const permitViewSchema = z.object({
  agentId: z.string(),
  agentTitle: z.string().optional(),
  provider: z.string().optional(),
  requestId: z.string(),
  name: z.string(),
  kind: z.enum(["tool", "plan", "question", "mode", "other"]),
  title: z.string().optional(),
  description: z.string().optional(),
  actions: z.array(z.object({ id: z.string(), label: z.string(), behavior: z.enum(["allow", "deny"]) })).optional(),
  pluginTool: z.boolean(),
  waitingSeconds: z.number(),
});

export const permitInboxRpc = defineRpc({
  name: "permit.inbox",
  input: z.object({}),
  output: z.object({
    pending: z.array(permitViewSchema),
    recent: z.array(
      z.object({ agentId: z.string(), requestId: z.string(), decision: z.enum(["allow", "deny"]), note: z.string().optional(), ts: z.string() }),
    ),
  }),
});

export const permitDecideRpc = defineRpc({
  name: "permit.decide",
  input: z.object({
    agentId: z.string(),
    requestId: z.string(),
    decision: z.enum(["allow", "deny"]),
    /** 拒绝时给 agent 的理由 */
    note: z.string().optional(),
    /** 选中 provider 自带的某个动作（如「始终允许」） */
    actionId: z.string().optional(),
    interrupt: z.boolean().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** 从台账里直接触发一次技能（发斜杠命令），并按 Qoder 的 skill-usage 记账。 */
export const skillRunRpc = defineRpc({
  name: "skill.run",
  input: z.object({ agentId: z.string(), name: z.string(), args: z.string().optional() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** 任务监控快照：Qoder 的会话顶栏浮层在同一份数据上渲染 */
export const monitorSnapshotSchema = z.object({
  agent: z.object({
    id: z.string(),
    title: z.string(),
    alias: z.string().optional(),
    provider: z.string(),
    workspaceId: z.string(),
    status: z.string(),
    lastError: z.string().nullable(),
    activeTurn: z.boolean(),
  }),
  attention: attentionViewSchema.nullable(),
  attentionItems: z.array(attentionViewSchema),
  quota: z.object({ exhausted: z.boolean(), detail: z.string().optional() }).nullable(),
  errorCards: z.array(z.object({
    key: z.string(),
    tone: z.enum(["bad", "warn"]),
    title: z.string(),
    detail: z.string(),
    actions: z.array(z.object({ kind: actionKindSchema, label: z.string(), hint: z.string().optional(), primary: z.boolean().optional() })),
  })),
  goal: z.object({
    objective: z.string(),
    status: z.string(),
    turnsUsed: z.number(),
    maxTurns: z.number().nullable(),
    overLimit: z.boolean(),
    timeUsedSeconds: z.number(),
    progressLine: z.string(),
    milestones: z.array(milestoneSchema).default([]),
    etaSeconds: z.number().nullable().default(null),
    ownerAgentId: z.string().optional(),
  }).nullable(),
  progress: z.object({
    current: z.number(),
    total: z.number(),
    completed: z.number(),
    open: z.number(),
    blocked: z.number(),
    allCompleted: z.boolean(),
  }),
  /** 当前工作区聚焦：该工作区的所有会话，每条带计划/进度/产物三段 */
  workspace: z.object({
    id: z.string(),
    title: z.string(),
    sessions: z.array(z.object({
      agentId: z.string(),
      title: z.string(),
      provider: z.string(),
      status: z.enum(["open", "doing", "blocked", "needs_input", "done"]),
      goal: z.string().optional(),
      note: z.string().optional(),
      receipt: z.string().optional(),
      evidence: z.string().optional(),
      pr: z.string().optional(),
      updatedAt: z.string(),
      /** 上一会话交接摘要（数据非指令），有则显示「上一会话交接」入口 */
      handoff: z.string().optional(),
    })),
  }).nullable(),
  tasks: z.array(z.object({
    no: z.number(),
    id: z.string(),
    title: z.string(),
    status: z.string(),
    owner: z.string().optional(),
    deps: z.array(z.string()),
    blockedBy: z.array(z.string()),
    note: z.string().optional(),
    evidence: z.string().optional(),
    needsInput: z.boolean().optional(),
    delivered: z.boolean().optional(),
    /** 与任务板同源：task=人工登记，session=用户开的对话自动投影 */
    source: z.enum(["task", "session"]).default("task"),
    agentId: z.string().optional(),
    receipt: z.string().optional(),
  })),
  permits: z.array(z.unknown()),
  questions: z.array(questionViewSchema),
  usage: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    totalCostUsd: z.number(),
    contextMax: z.number().optional(),
    contextUsed: z.number().optional(),
  }).nullable(),
  scope: z.enum(["agent", "board"]),
  generatedAt: z.string(),
});

export const monitorSnapshotRpc = defineRpc({
  name: "monitor.snapshot",
  input: z.object({ agentId: z.string() }),
  output: monitorSnapshotSchema,
});

/** 会话导出（对齐 Qoder chat.sessionShare：JSON/Markdown/HTML，落本地，不做公开链接） */
/** 错误卡主按钮与会话动作：重试 / 追加轮次 / 换模型续跑 / 重载 / 归档。 */
export const agentActRpc = defineRpc({
  name: "agent.act",
  input: z.object({
    agentId: z.string(),
    action: actionKindSchema,
    requestId: z.string().min(1).max(120),
    note: z.string().optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

export const shareExportRpc = defineRpc({
  name: "share.export",
  input: z.object({
    agentId: z.string(),
    format: z.enum(["md", "html", "json"]).default("md"),
    limit: z.number().int().positive().max(2000).optional(),
    save: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    path: z.string().optional(),
    text: z.string().optional(),
    rows: z.number().optional(),
  }),
});
