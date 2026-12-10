import { defineAgentTool } from "@getpaseo/plugin/server";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { appendEvent, workflowRoot } from "./store";
import { agentDisplayNames } from "./names";
import { normalizeGoal } from "./compat.mjs";
import type { goalViewSchema, milestoneSchema } from "../shared/parity";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { runVerification } from "./goal-verify";

type GoalView = z.infer<typeof goalViewSchema>;
type GoalStatus = GoalView["status"];
type Milestone = z.infer<typeof milestoneSchema>;

interface GoalRecord {
  objective: string;
  status: GoalStatus;
  turnsUsed: number;
  maxTurns: number | null;
  timeUsedSeconds: number;
  startedAt: string;
  updatedAt: string;
  lastTickAt: number;
  provider: string;
  title?: string;
  milestones?: Milestone[];
  ownerAgentId?: string;
  /** 伪自动驱动：每轮结束后自动给本会话发"继续推进目标"消息 */
  autoDrive?: boolean;
  /** 连续自动驱动的轮数（用于提示与护栏） */
  autoDriveTurns?: number;
  /** 无人值守模式：设目标时自动切权限模式，避免等拍板 */
  autoMode?: boolean;
  originalModeId?: string | null;
  unattendedModeId?: string | null;
  /** 本轮开始时间（epoch ms）。turn.before 写、turn.after 清，用来让计时反映"正在进行的一轮"而不是只在轮末跳一下 */
  activeSince?: number | null;
}

const goalsPath = join(workflowRoot, "goals.json");
let cache: { at: number; goals: Record<string, GoalRecord> } | null = null;

function readGoals(): Record<string, GoalRecord> {
  if (cache && Date.now() - cache.at < 5_000) return cache.goals;
  let goals: Record<string, GoalRecord> = {};
  try {
    if (existsSync(goalsPath)) {
      const parsed = JSON.parse(readFileSync(goalsPath, "utf8")) as { goals?: Record<string, GoalRecord> };
      if (parsed && typeof parsed === "object" && parsed.goals) {
        // 兼容层：v1 目标没有 milestones，旧记录可能缺计数/时间戳。
        const normalized: Record<string, GoalRecord> = {};
        for (const [agentId, raw] of Object.entries(parsed.goals)) {
          const { goal } = normalizeGoal(agentId, raw);
          if (goal) normalized[agentId] = goal as unknown as GoalRecord;
        }
        goals = normalized;
      }
    }
  } catch (error) {
    console.log(`[goal] goals.json 读失败，按空表继续：${(error as Error)?.message ?? error}`);
  }
  cache = { at: Date.now(), goals };
  return goals;
}

function writeGoals(goals: Record<string, GoalRecord>): void {
  try {
    mkdirSync(workflowRoot, { recursive: true });
    writeFileSync(goalsPath, `${JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), goals }, null, 2)}\n`, "utf8");
    cache = { at: Date.now(), goals };
  } catch (error) {
    console.log(`[goal] goals.json 写失败：${(error as Error)?.message ?? error}`);
  }
}

/** ETA：抄 dsh-goal 的「已运行时间/已完成里程碑数 × 剩余里程碑数」 */
function etaSeconds(g: GoalRecord): number | null {
  const ms = g.milestones ?? [];
  if (!ms.length) return null;
  const done = ms.filter(m => m.status === "completed").length;
  if (done === 0) return null;
  const remaining = ms.filter(m => m.status !== "completed").length;
  if (remaining === 0) return 0;
  return Math.round((g.timeUsedSeconds / done) * remaining);
}

export function listGoals(): GoalView[] {
  const names = agentDisplayNames();
  const now = Date.now();
  return Object.entries(readGoals())
    .map(([agentId, g]) => ({
      agentId,
      objective: g.objective,
      status: g.status,
      turnsUsed: g.turnsUsed,
      maxTurns: g.maxTurns ?? null,
      timeUsedSeconds: Math.round(g.timeUsedSeconds),
      startedAt: g.startedAt,
      updatedAt: g.updatedAt,
      provider: g.provider,
      title: names[agentId] ?? g.title,
      overLimit: g.maxTurns != null && g.turnsUsed >= g.maxTurns,
      milestones: g.milestones ?? [],
      etaSeconds: etaSeconds(g),
      ownerAgentId: g.ownerAgentId,
      autoDrive: Boolean(g.autoDrive),
      autoMode: Boolean(g.autoMode),
      originalModeId: g.originalModeId,
      unattendedModeId: g.unattendedModeId,
      // 超过 2h 的 activeSince 当作脏标记（插件重载/钩子丢事件会把计时器挂死），不再对外报进行中
      runningSince: g.status === "active" && g.activeSince && now - g.activeSince < 7_200_000 ? g.activeSince : null,
    }))
    .sort((a, b) => (a.status === "active" ? -1 : 1) - (b.status === "active" ? -1 : 1) || b.updatedAt.localeCompare(a.updatedAt));
}

export function getGoal(agentId: string): GoalRecord | null {
  return readGoals()[agentId] ?? null;
}

export interface SetGoalPatch {
  objective?: string;
  status?: GoalStatus;
  maxTurns?: number | null;
  provider?: string;
  title?: string;
  reset?: boolean;
  milestones?: Milestone[];
  ownerAgentId?: string;
  take?: boolean;
  autoDrive?: boolean;
  autoMode?: boolean;
  originalModeId?: string | null;
  unattendedModeId?: string | null;
}

export function setGoal(agentId: string, patch: SetGoalPatch): { ok: boolean; message: string } {
  const goals = readGoals();
  const now = new Date().toISOString();
  const current: GoalRecord = goals[agentId] ?? {
    objective: patch.objective ?? "（未填写目标）",
    status: "active",
    turnsUsed: 0,
    maxTurns: null,
    timeUsedSeconds: 0,
    startedAt: now,
    updatedAt: now,
    lastTickAt: Date.now(),
    provider: patch.provider ?? "",
    milestones: [],
    ownerAgentId: agentId,
  };
  const next: GoalRecord = {
    ...current,
    objective: patch.objective ?? current.objective,
    status: patch.status ?? current.status,
    maxTurns: patch.maxTurns === undefined ? current.maxTurns : patch.maxTurns,
    provider: patch.provider || current.provider,
    title: patch.title ?? current.title,
    milestones: patch.milestones ?? current.milestones ?? [],
    ownerAgentId: patch.take ? agentId : (patch.ownerAgentId ?? current.ownerAgentId ?? agentId),
    autoDrive: patch.autoDrive === undefined ? current.autoDrive : patch.autoDrive,
    autoDriveTurns: patch.reset ? 0 : current.autoDriveTurns,
    autoMode: patch.autoMode === undefined ? current.autoMode : patch.autoMode,
    originalModeId: patch.originalModeId === undefined ? current.originalModeId : patch.originalModeId,
    unattendedModeId: patch.unattendedModeId === undefined ? current.unattendedModeId : patch.unattendedModeId,
    turnsUsed: patch.reset ? 0 : current.turnsUsed,
    timeUsedSeconds: patch.reset ? 0 : current.timeUsedSeconds,
    startedAt: patch.reset ? now : current.startedAt,
    lastTickAt: patch.reset ? Date.now() : current.lastTickAt,
    activeSince: patch.reset ? null : current.activeSince ?? null,
    updatedAt: now,
  };
  goals[agentId] = next;
  writeGoals(goals);
  appendEvent(
    "goal.set",
    { agentId, objective: next.objective, status: next.status, maxTurns: next.maxTurns, turnsUsed: next.turnsUsed, milestones: next.milestones?.length ?? 0 },
    `agent:${agentId}`,
  );
  return { ok: true, message: `目标已登记：${next.objective.slice(0, 40)}｜预算 ${next.turnsUsed}/${next.maxTurns ?? "∞"} 轮${next.milestones?.length ? ` · ${next.milestones.length} 个里程碑` : ""}` };
}

/** take：把另一个会话持有的目标接管到当前 agentId（Qoder /goal take 语义） */
export function takeGoal(fromAgentId: string, toAgentId: string): { ok: boolean; message: string } {
  const goals = readGoals();
  const g = goals[fromAgentId];
  if (!g) return { ok: false, message: "没有可接管的目标" };
  if (g.ownerAgentId && g.ownerAgentId !== fromAgentId && g.ownerAgentId !== toAgentId) {
    return { ok: false, message: `目标由 ${g.ownerAgentId.slice(0, 8)} 持有，请先从持有者接管` };
  }
  const now = new Date().toISOString();
  // 转移而非复制：源目标暂停并标记已转交，避免两个会话都显示活跃目标
  goals[fromAgentId] = { ...g, status: "paused", updatedAt: now, title: `${g.title ?? ""}（已转交 ${toAgentId.slice(0, 8)}）`.trim() };
  goals[toAgentId] = { ...g, ownerAgentId: toAgentId, status: g.status === "paused" ? "active" : g.status, updatedAt: now };
  writeGoals(goals);
  appendEvent("goal.taken", { fromAgentId, toAgentId, objective: g.objective }, `agent:${toAgentId}`);
  return { ok: true, message: `已接管目标：${g.objective.slice(0, 40)}（原会话已暂停）` };
}

/**
 * 每轮的真实开始时刻（epoch ms）。`agent.turn.before` 无条件写——**哪怕那时还没登记目标**，
 * 否则「一轮跑到一半才设目标」就只能拿设目标此刻当起点，前面跑掉的二十多分钟全丢。
 * 插件重载后表是空的，那种情况回落到设目标此刻（listGoals 的 2h 门闸仍然兜着）。
 */
const turnStarts = new Map<string, number>();

export function noteTurnStart(agentId: string, at = Date.now()): void {
  turnStarts.set(agentId, at);
}

/** 轮结束/会话关闭就删：留着旧时间戳会在下一轮误当起点 */
export function noteTurnFinish(agentId: string): void {
  turnStarts.delete(agentId);
}

export function turnStartOf(agentId: string): number | null {
  return turnStarts.get(agentId) ?? null;
}

/** turn.before / 设目标时打点：给已登记目标的会话记本轮开始时间，让 UI 能反映正在跑的这一轮 */
export function markTurnStart(agentId: string, atMs?: number): void {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g || g.activeSince) return;
  const now = Date.now();
  // 只有落在 (now-2h, now] 的起点才可信：钩子丢事件留下的旧时间戳会把计时挂成几个小时
  g.activeSince = atMs && atMs <= now && now - atMs < 7_200_000 ? atMs : now;
  writeGoals(goals);
}

/** 会话被关闭：清掉进行中标志，别让用时一直涨（这一轮没跑完就不计） */
export function markTurnEnd(agentId: string): void {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g || !g.activeSince) return;
  g.activeSince = null;
  writeGoals(goals);
}

/** 每轮结束记账：只给已登记目标的会话累计，没登记就不制造噪音。 */
export function recordTurn(agent: PluginHookAgent, outcome: "completed" | "failed" | "canceled"): void {
  const goals = readGoals();
  const g = goals[agent.id];
  if (!g) return;
  const now = Date.now();
  // 优先按本轮实际开始算（不含排队空闲）；turn.before 没跑到就退回上次记账点，老数据也不会算成负数
  const elapsed = Math.max(0, (now - (g.activeSince || g.lastTickAt || now)) / 1000);
  const next: GoalRecord = {
    ...g,
    turnsUsed: g.turnsUsed + 1,
    timeUsedSeconds: g.timeUsedSeconds + elapsed,
    lastTickAt: now,
    activeSince: null,
    updatedAt: new Date(now).toISOString(),
    provider: agent.provider || g.provider,
  };
  goals[agent.id] = next;
  writeGoals(goals);
  const over = next.maxTurns != null && next.turnsUsed >= next.maxTurns;
  appendEvent(
    over ? "goal.over_limit" : "goal.tick",
    { agentId: agent.id, turnsUsed: next.turnsUsed, maxTurns: next.maxTurns, timeUsedSeconds: Math.round(next.timeUsedSeconds), outcome },
    `agent:${agent.id}`,
  );
}

/**
 * 伪自动驱动：判断是否给本会话发下一条继续消息（Qoder autoDrive 的轻量版）。
 * 护栏：目标 inactive/blocked、超预算、needs_input 都不驱动；trigger=turn_end 还要求本轮成功。
 * trigger=publish 用于「会话空闲时点发布」——那种情况永远不会产生 turn.after，不当场催就没人推进。
 * 返回要发给当前会话的提示文本，null 表示不驱动。
 */
export function nextAutoDrive(
  agentId: string,
  outcome: "completed" | "failed" | "canceled",
  trigger: "turn_end" | "publish" = "turn_end",
): string | null {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g || !g.autoDrive || g.status !== "active") return null;
  if (trigger === "turn_end" && outcome !== "completed") return null;
  if (g.ownerAgentId && g.ownerAgentId !== agentId) return null;
  if (g.maxTurns != null && g.turnsUsed >= g.maxTurns) return null;
  const ms = g.milestones ?? [];
  const pending = ms.find(m => m.status !== "completed");
  const done = ms.filter(m => m.status === "completed").length;
  // 累计自动驱动轮数并落盘（用于下次提示与审计）
  g.autoDriveTurns = (g.autoDriveTurns ?? 0) + 1;
  g.updatedAt = new Date().toISOString();
  writeGoals(goals);
  appendEvent("goal.auto_drive", {
    agentId, trigger, turnsUsed: g.turnsUsed, autoDriveTurns: g.autoDriveTurns,
    nextMilestone: pending?.id ?? null,
  }, `agent:${agentId}`);
  const msLine = ms.length
    ? `当前里程碑 ${done}/${ms.length}，下一个：${pending?.title ?? "全部完成"}。`
    : "";
  return `继续推进目标：${g.objective}。${msLine}这是自动驱动第 ${g.autoDriveTurns} 轮（已用 ${g.turnsUsed}${g.maxTurns ? `/${g.maxTurns}` : ""} 轮）。做完本轮就交回执，不要停下来等我说话；若遇到需要我拍板的事，明确说"需要输入"并停住。`;
}

export function progressLine(agentId: string): string | null {
  const g = getGoal(agentId);
  if (!g) return null;
  const ms = g.milestones ?? [];
  const done = ms.filter(m => m.status === "completed").length;
  const eta = etaSeconds(g);
  return `目标：${g.objective}｜进度 ${g.turnsUsed}/${g.maxTurns ?? "不限"} 轮 · 已用 ${Math.round(g.timeUsedSeconds)}s${eta != null ? ` · 预计还需 ${eta}s` : ""}${ms.length ? ` · 里程碑 ${done}/${ms.length}` : ""} · 状态 ${g.status}`;
}

// ---------- 里程碑操作 ----------

function sanitizeMilestones(input: unknown[]): Milestone[] {
  return input.map((m: any, idx: number) => ({
    id: String(m?.id ?? `m-${idx + 1}`),
    title: String(m?.title ?? `里程碑 ${idx + 1}`).slice(0, 200),
    status: ["pending", "in_progress", "completed", "failed"].includes(m?.status) ? m.status : "pending",
    dependsOn: Array.isArray(m?.dependsOn) ? m.dependsOn.map(String) : [],
    checklist: Array.isArray(m?.checklist) ? m.checklist.map((c: any, ci: number) => ({
      id: String(c?.id ?? `cl-${idx + 1}-${ci + 1}`),
      text: String(typeof c === "string" ? c : (c?.text ?? "")).slice(0, 200),
      done: Boolean(c?.done),
    })) : [],
    verificationCommand: m?.verificationCommand ? String(m.verificationCommand).slice(0, 400) : null,
    verificationError: m?.verificationError ? String(m.verificationError).slice(0, 200) : undefined,
    completedAt: m?.completedAt ? String(m.completedAt) : undefined,
    notes: m?.notes ? String(m.notes).slice(0, 400) : undefined,
  }));
}

export interface MilestoneOpResult { ok: boolean; message: string }

export function setMilestones(agentId: string, milestones: unknown[]): MilestoneOpResult {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g) return { ok: false, message: "请先登记目标" };
  g.milestones = sanitizeMilestones(milestones);
  g.updatedAt = new Date().toISOString();
  writeGoals(goals);
  appendEvent("goal.milestones", { agentId, count: g.milestones.length }, `agent:${agentId}`);
  return { ok: true, message: `已设 ${g.milestones.length} 个里程碑` };
}

export function addMilestone(agentId: string, input: { title?: string; verificationCommand?: string | null; dependsOn?: string[]; checklist?: Array<{ text: string; done?: boolean }> }): MilestoneOpResult {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g) return { ok: false, message: "请先登记目标" };
  const list = g.milestones ?? [];
  const id = `m-${list.length + 1}`;
  const m: Milestone = {
    id,
    title: (input.title ?? `里程碑 ${list.length + 1}`).slice(0, 200),
    status: "pending",
    dependsOn: input.dependsOn ?? [],
    checklist: (input.checklist ?? []).map((c, i) => ({ id: `cl-${list.length + 1}-${i + 1}`, text: c.text.slice(0, 200), done: Boolean(c.done) })),
    verificationCommand: input.verificationCommand ? String(input.verificationCommand).slice(0, 400) : null,
  };
  list.push(m);
  g.milestones = list;
  g.updatedAt = new Date().toISOString();
  writeGoals(goals);
  return { ok: true, message: `已加里程碑 ${id}：${m.title}` };
}

/** 完成里程碑：依赖门闸 + 验证命令门禁（抄 dsh-goal MilestoneManager.completeMilestone） */
function agentCwd(agentId: string): string {
  const root = join(homedir(), ".paseo", "agents");
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const f = join(root, d.name, `${agentId}.json`);
      if (!existsSync(f)) continue;
      return String((JSON.parse(readFileSync(f, "utf8")) as { cwd?: string }).cwd ?? "");
    }
  } catch { /* ignore */ }
  return "";
}

export function completeMilestone(agentId: string, milestoneId: string, cwd = "", notes?: string): MilestoneOpResult {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g) return { ok: false, message: "请先登记目标" };
  const list = g.milestones ?? [];
  const m = list.find(x => x.id === milestoneId);
  if (!m) return { ok: false, message: `没有里程碑 ${milestoneId}` };
  const incomplete = (m.dependsOn ?? []).filter(dep => !list.find(x => x.id === dep) || list.find(x => x.id === dep)?.status !== "completed");
  if (incomplete.length) return { ok: false, message: `前置里程碑未完成：${incomplete.join(", ")}` };
  if (m.verificationCommand) {
    const v = runVerification(m.verificationCommand, cwd || agentCwd(agentId) || homedir());
    if (!v.ok) {
      m.verificationError = v.error ?? "验证失败";
      g.updatedAt = new Date().toISOString();
      writeGoals(goals);
      appendEvent("goal.verification_failed", { agentId, milestoneId, command: m.verificationCommand, error: m.verificationError }, `agent:${agentId}`);
      return { ok: false, message: `验证门禁未过：${m.verificationError}${v.output ? ` · ${v.output.slice(-160)}` : ""}` };
    }
    m.verificationError = undefined;
  }
  m.status = "completed";
  m.completedAt = new Date().toISOString();
  if (notes) m.notes = notes.slice(0, 400);
  m.checklist.forEach(c => { c.done = true; });
  g.updatedAt = new Date().toISOString();
  writeGoals(goals);
  appendEvent("goal.milestone_done", { agentId, milestoneId, title: m.title }, `agent:${agentId}`);
  const allDone = list.every(x => x.status === "completed");
  if (allDone && g.status === "active") {
    g.status = "complete";
    g.updatedAt = new Date().toISOString();
    writeGoals(goals);
    appendEvent("goal.complete", { agentId, objective: g.objective }, `agent:${agentId}`);
    return { ok: true, message: `里程碑 ${milestoneId} 完成，全部达成 → 目标已完成` };
  }
  return { ok: true, message: `里程碑 ${milestoneId} 完成：${m.title}` };
}

export function toggleChecklist(agentId: string, milestoneId: string, index: number, done?: boolean): MilestoneOpResult {
  const goals = readGoals();
  const g = goals[agentId];
  const m = g?.milestones?.find(x => x.id === milestoneId);
  if (!m) return { ok: false, message: `没有里程碑 ${milestoneId}` };
  const item = m.checklist[index];
  if (!item) return { ok: false, message: `清单项 ${index} 不存在` };
  item.done = done === undefined ? !item.done : done;
  g!.updatedAt = new Date().toISOString();
  writeGoals(goals);
  return { ok: true, message: `${item.text} → ${item.done ? "已完成" : "未完成"}` };
}

export function removeMilestone(agentId: string, milestoneId: string): MilestoneOpResult {
  const goals = readGoals();
  const g = goals[agentId];
  if (!g) return { ok: false, message: "请先登记目标" };
  const before = g.milestones?.length ?? 0;
  g.milestones = (g.milestones ?? []).filter(x => x.id !== milestoneId);
  if (g.milestones.length === before) return { ok: false, message: `没有里程碑 ${milestoneId}` };
  g.updatedAt = new Date().toISOString();
  writeGoals(goals);
  return { ok: true, message: `已删除里程碑 ${milestoneId}` };
}

/** 目标与轮次预算工具：对齐 Qoder /goal 子命令族。 */
export function buildGoalTools() {
  const tool = defineAgentTool({
    name: "wf_goal",
    title: "目标与轮次预算",
    description:
      "长任务开工前登记目标并持续跟踪。action=set 建/改目标（objective+maxTurns）；status 看进度；pause/resume/complete/clear 改状态；" +
      "take 接管其他会话的目标；milestone 操作里程碑（set/add/complete/check/remove，complete 会跑验证门禁）。每轮自动记账，超预算提醒。",
    input: z.object({
      action: z.enum(["set", "status", "pause", "resume", "complete", "clear", "take", "milestone", "autodrive", "automode"]).describe("命令族，对齐 Qoder /goal"),
      objective: z.string().optional(),
      maxTurns: z.number().int().positive().nullable().optional(),
      autoDrive: z.boolean().optional().describe("伪自动驱动开关；autodrive 动作使用，set 时默认 true"),
      autoMode: z.boolean().optional().describe("无人值守模式开关；automode 动作使用，set 时默认 true"),
      targetAgentId: z.string().optional().describe("take 时指定源会话"),
      milestoneOp: z.enum(["set", "add", "complete", "check", "remove"]).optional(),
      milestoneId: z.string().optional(),
      milestoneTitle: z.string().optional(),
      checklist: z.array(z.object({ text: z.string(), done: z.boolean().optional() })).optional(),
      dependsOn: z.array(z.string()).optional(),
      verificationCommand: z.string().nullable().optional(),
      checkIndex: z.number().int().optional(),
      checkDone: z.boolean().optional(),
      notes: z.string().optional(),
    }),
    execute: (input, context) => {
      const id = context.agent.id;
      switch (input.action) {
        case "status":
          return { text: progressLine(id) ?? "当前没有活跃目标" };
        case "pause":
        case "resume":
        case "complete": {
          const status = input.action === "pause" ? "paused" : input.action === "resume" ? "active" : "complete";
          const r = setGoal(id, { status, provider: context.agent.provider });
          return { text: r.message, isError: !r.ok };
        }
        case "clear": {
          const g = getGoal(id);
          if (!g) return { text: "当前没有目标可清除", isError: true };
          const r = setGoal(id, { reset: true, status: "paused", objective: g.objective });
          return { text: `目标已重置（保留描述）：${r.message}`, isError: !r.ok };
        }
        case "take": {
          if (!input.targetAgentId) return { text: "take 需要 targetAgentId", isError: true };
          const r = takeGoal(input.targetAgentId, id);
          return { text: r.message, isError: !r.ok };
        }
        case "autodrive": {
          const on = input.autoDrive ?? true;
          const r = setGoal(id, { autoDrive: on });
          return { text: on ? "伪自动驱动已开启：每轮结束自动发继续消息（超预算/失败/需输入时自动停）" : "伪自动驱动已关闭", isError: !r.ok };
        }
        case "automode": {
          const on = input.autoMode ?? true;
          const r = setGoal(id, { autoMode: on });
          return { text: on ? "无人值守模式已开启（切到 auto/yolo，目标结束自动恢复原模式）" : "无人值守模式已关闭（恢复原模式）", isError: !r.ok };
        }
        case "milestone": {
          if (!input.milestoneOp) return { text: "milestone 需要 milestoneOp", isError: true };
          let r: MilestoneOpResult;
          switch (input.milestoneOp) {
            case "set": r = setMilestones(id, (input.checklist ?? []).map(c => ({ title: c.text, checklist: [] }))); break;
            case "add": r = addMilestone(id, { title: input.milestoneTitle, verificationCommand: input.verificationCommand, dependsOn: input.dependsOn, checklist: input.checklist }); break;
            case "complete": r = completeMilestone(id, input.milestoneId ?? "", String((context.agent as any).cwd ?? ""), input.notes); break;
            case "check": r = toggleChecklist(id, input.milestoneId ?? "", input.checkIndex ?? 0, input.checkDone); break;
            case "remove": r = removeMilestone(id, input.milestoneId ?? ""); break;
          }
          return { text: r.message, isError: !r.ok };
        }
        case "set":
        default: {
          if (!input.objective?.trim()) {
            const line = progressLine(id);
            return { text: line ?? "用 wf_goal action=set objective=... 登记目标" };
          }
          const r = setGoal(id, {
            objective: input.objective.trim(),
            maxTurns: input.maxTurns === undefined ? null : input.maxTurns,
            status: "active",
            provider: context.agent.provider,
            autoDrive: input.autoDrive ?? true,
            autoMode: input.autoMode ?? true,
          });
          // agent 调本工具时必然正跑着一轮，而 agent.turn.before 早过去了 —— 不打这个点，本轮结束时计时仍是 0
          if (r.ok) markTurnStart(id, turnStartOf(id) ?? undefined);
          return { text: r.message, isError: !r.ok };
        }
      }
    },
  });
  return [tool];
}

export function goalSelfTest(): string {
  const checks: Array<[string, boolean]> = [
    ["验证门禁 selfTest", runVerification("  ").ok === false],
    ["ETA 有里程碑才算", etaSeconds({ milestones: [], timeUsedSeconds: 10 } as unknown as GoalRecord) === null],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([n]) => n);
  return `goal selfTest ${failed.length ? `FAIL: ${failed.join(",")}` : `${checks.length}/${checks.length}`}`;
}
