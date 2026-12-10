import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendEvent, workflowRoot } from "./store";
import { routeTask } from "../shared/routing.mjs";
import { availableT1Models } from "./balance.mjs";
import { readQuotaState } from "./quota.mjs";
import { healthGate, isOpen, recordFailure, recordSuccess } from "./provider-health.mjs";

const configPath = join(workflowRoot, "relay.json");
const ledgerPath = join(workflowRoot, "relay.jsonl");

export interface RelayCandidate {
  provider: string;
  model: string;
  /** 各 provider 的权限模式名不通用：glm 只认 bypass_permissions，qwen-code 只认 yolo。 */
  mode?: string;
}

export interface RelayConfig {
  enabled: boolean;
  dryRun: boolean;
  silentFailureEnabled: boolean;
  maxRelaysPerAgent: number;
  cooldownMs: number;
  modeId: string;
  /** 接力会话 create 后的探活窗口（ms）；缺省 25000。命中模型级失败则换下一候选。 */
  probeTimeoutMs?: number;
  /**
   * 「静默失败」判定的宽限窗口（ms），缺省 45000；0=关掉宽限（退回旧行为，观察到就接力）。
   * 为什么需要：turn.after 常常在**用户刚发出下一条消息**的几十毫秒内触发，那一刻「最后一条
   * user_message 之后没有 assistant_message」是正常中间态，不是罢工——必须先等一会复看。
   */
  silentGraceMs?: number;
  candidates: RelayCandidate[];
}

/** 顺序按 ~/.ai-rules/dispatch.md：T0 固定免费 → T1 免费额度池，排除失败方。 */
export const defaultRelayConfig: RelayConfig = {
  enabled: true,
  dryRun: false,
  silentFailureEnabled: true,
  maxRelaysPerAgent: 2,
  cooldownMs: 10 * 60 * 1000,
  modeId: "fullAccess",
  silentGraceMs: 45_000,
  candidates: [
    { provider: "glm", model: "glm-4.7-flash", mode: "bypass_permissions" },
    { provider: "codebuddy-code", model: "hy4free", mode: "fullAccess" },
    { provider: "qwen-code", model: "qwen3.8-flash", mode: "yolo" },
  ],
};

export function readRelayConfig(): RelayConfig {
  try {
    if (!existsSync(configPath)) return defaultRelayConfig;
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<RelayConfig>;
    const candidates =
      Array.isArray(raw.candidates) && raw.candidates.length
        ? raw.candidates
            .filter(
              (c): c is RelayCandidate =>
                Boolean(c) && typeof c.provider === "string" && typeof c.model === "string",
            )
            .map((c) => ({
              provider: c.provider,
              model: c.model,
              mode: typeof c.mode === "string" && c.mode ? c.mode : undefined,
            }))
        : defaultRelayConfig.candidates;
    return { ...defaultRelayConfig, ...raw, candidates };
  } catch (error) {
    console.log(`[relay] 配置读取失败，用默认值：${(error as Error)?.message ?? error}`);
    return defaultRelayConfig;
  }
}

export interface RelayRecord {
  ts: string;
  sourceAgentId: string;
  kind: "failed" | "silent";
  reason: string;
  fromProvider: string;
  fromModel: string | null;
  provider: string;
  model: string;
  relayAgentId: string | null;
  ok: boolean;
  message?: string;
}

function readLedger(): RelayRecord[] {
  try {
    if (!existsSync(ledgerPath)) return [];
    return readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as RelayRecord];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function appendLedger(record: RelayRecord): void {
  mkdirSync(workflowRoot, { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
}

/** 接力出来的会话记在这里，它自己再失败时不连锁。 */
const relayAgentIds = new Set<string>();
const inFlight = new Set<string>();
/** 等待宽限复看的定时器：插件 reload/dispose 时一律清掉，避免旧 closure 拿已失效的句柄去接力。 */
const pendingGrace = new Set<ReturnType<typeof setTimeout>>();

export function initRelay(): void {
  for (const record of readLedger()) {
    if (record.relayAgentId) relayAgentIds.add(record.relayAgentId);
  }
  const cfg = readRelayConfig();
  console.log(
    `[relay] enabled=${cfg.enabled} dryRun=${cfg.dryRun} 上限=${cfg.maxRelaysPerAgent} 冷却=${cfg.cooldownMs / 1000}s 静默宽限=${(cfg.silentGraceMs ?? 45_000) / 1000}s 候选=${cfg.candidates.map((c) => `${c.provider}/${c.model}${c.mode ? `(${c.mode})` : ""}`).join(" → ")} 历史接力会话=${relayAgentIds.size}`,
  );
  for (const line of selfTest()) console.log(`[relay] ${line}`);
}

export function disposeRelay(): void {
  for (const timer of pendingGrace) clearTimeout(timer);
  pendingGrace.clear();
  inFlight.clear();
}

/** 纯判定，方便自检与复查，不依赖插件运行时。 */
export interface RelayDecisionInput {
  outcomeKind: string;
  errorMessage: string | null;
  hasUserMessage: boolean;
  lastUserHasReply: boolean;
  isRelayAgent: boolean;
  relayCount: number;
  cooldownRemainingMs: number;
  silentFailureEnabled: boolean;
  maxRelaysPerAgent: number;
}

export interface RelayDecision {
  relay: boolean;
  kind: "failed" | "silent" | null;
  reason: string;
}

/**
 * daemon 侧的并发拒绝：原会话还活着，不是模型/额度失败，接力只会白吃 maxRelaysPerAgent 配额。
 * 2026-11-20 实测会话 d4e08edd：用户插话连击出 4 次 canceled，随后一次
 * "A foreground turn is already active" 被当 failed 接力，吃掉 2 次配额里的 1 次，
 * 导致 13 分钟后那次真静默失败接力完就到上限。
 */
const TRANSIENT_DAEMON_ERRORS = [/foreground turn is already active/i];

export function decideRelay(input: RelayDecisionInput): RelayDecision {
  const skip = (reason: string, kind: "failed" | "silent" | null = null): RelayDecision => ({
    relay: false,
    kind,
    reason,
  });
  if (input.isRelayAgent) return skip("接力会话自身不再连锁");
  if (input.outcomeKind === "canceled") return skip("用户主动取消");
  const errorMessage = input.errorMessage ?? "";
  if (input.outcomeKind === "failed" && TRANSIENT_DAEMON_ERRORS.some((pattern) => pattern.test(errorMessage))) {
    return skip(`daemon 并发拒绝，原会话仍在运行，不算失败：${errorMessage}`, "failed");
  }
  if (input.outcomeKind !== "completed" && input.outcomeKind !== "failed") {
    return skip(`未处理的 outcome=${input.outcomeKind}`);
  }

  let kind: "failed" | "silent";
  let reason: string;
  if (input.outcomeKind === "failed") {
    kind = "failed";
    reason = input.errorMessage || "turn 失败（无错误文本）";
  } else if (input.hasUserMessage && !input.lastUserHasReply && input.silentFailureEnabled) {
    kind = "silent";
    reason = "turn 标记 completed，但最后一条用户消息之后没有任何回复（上游请求疑似被静默吞掉）";
  } else {
    return skip("本轮有正常产出");
  }

  if (input.relayCount >= input.maxRelaysPerAgent) {
    return skip(`已达接力上限 ${input.maxRelaysPerAgent}：${reason}`, kind);
  }
  if (input.cooldownRemainingMs > 0) {
    return skip(`冷却中（剩 ${Math.ceil(input.cooldownRemainingMs / 1000)}s）：${reason}`, kind);
  }
  return { relay: true, kind, reason };
}

export function selfTest(): string[] {
  const base: RelayDecisionInput = {
    outcomeKind: "completed",
    errorMessage: null,
    hasUserMessage: true,
    lastUserHasReply: true,
    isRelayAgent: false,
    relayCount: 0,
    cooldownRemainingMs: 0,
    silentFailureEnabled: true,
    maxRelaysPerAgent: 2,
  };
  const cases: { name: string; patch: Partial<RelayDecisionInput>; expect: boolean }[] = [
    { name: "正常完成不接力", patch: {}, expect: false },
    { name: "failed/429 接力", patch: { outcomeKind: "failed", errorMessage: "429 Rate limit reached" }, expect: true },
    { name: "零产出静默失败接力", patch: { lastUserHasReply: false }, expect: true },
    { name: "canceled 不接力", patch: { outcomeKind: "canceled", lastUserHasReply: false }, expect: false },
    {
      name: "daemon 并发拒绝不接力",
      patch: { outcomeKind: "failed", errorMessage: "A foreground turn is already active" },
      expect: false,
    },
    { name: "接力会话自身不连锁", patch: { outcomeKind: "failed", errorMessage: "x", isRelayAgent: true }, expect: false },
    { name: "超上限不接力", patch: { outcomeKind: "failed", errorMessage: "x", relayCount: 2 }, expect: false },
    { name: "冷却中不接力", patch: { outcomeKind: "failed", errorMessage: "x", cooldownRemainingMs: 300_000 }, expect: false },
    { name: "关掉静默检测不接力", patch: { lastUserHasReply: false, silentFailureEnabled: false }, expect: false },
    { name: "取不到用户消息不误判", patch: { hasUserMessage: false, lastUserHasReply: false }, expect: false },
  ];
  return cases.map((c) => {
    const got = decideRelay({ ...base, ...c.patch });
    const ok = got.relay === c.expect;
    return `${ok ? "OK" : "FAIL"} 自检「${c.name}」→ relay=${got.relay}（${got.reason}）`;
  });
}

interface ConversationContext {
  first: string;
  lastUser: string;
  lastAssistant: string;
  lastUserHasReply: boolean;
}

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);

/** 会话正文里可能带配对链接、token 等凭证，接力任务书落盘前先脱敏。 */
function redact(text: string): string {
  return text
    .replace(/https?:\/\/[^\s)]+/g, (match) =>
      /(offer|token|key|secret|password|code)=/i.test(match) || match.length > 120 ? "[已脱敏链接]" : match,
    )
    .replace(/\beyJ[A-Za-z0-9_-]{40,}\b/g, "[已脱敏凭证]");
}

function textOf(entry: Record<string, unknown>): string {
  const raw =
    typeof entry.text === "string" ? entry.text : typeof entry.content === "string" ? entry.content : "";
  return redact(raw.replace(/\s+/g, " ").trim());
}

export async function collectContext(paseo: unknown, agentId: string): Promise<ConversationContext> {
  const empty: ConversationContext = { first: "", lastUser: "", lastAssistant: "", lastUserHasReply: false };
  try {
    const handle = (paseo as { agents: { ref: (id: string) => unknown } }).agents.ref(agentId) as {
      timeline: { refetch: (options: Record<string, unknown>) => Promise<unknown> };
    };
    const payload = (await Promise.race([
      handle.timeline.refetch({ direction: "tail", limit: 160 }),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("timeline timeout")), 8000);
        timer.unref?.();
      }),
    ])) as { items?: unknown; entries?: unknown };
    const raw = payload.items ?? payload.entries;
    const items = Array.isArray(raw) ? raw : [];
    let first = "";
    let lastUser = "";
    let lastAssistant = "";
    let hasReply = false;
    for (const item of items) {
      // daemon 返回 { provider, item } 包装层，真正的条目在里面
      const entry = ((item as { item?: unknown })?.item ?? item) as Record<string, unknown>;
      if (!entry || typeof entry !== "object") continue;
      const text = textOf(entry);
      if (!text) continue;
      if (entry.type === "user_message") {
        if (!first) first = text;
        lastUser = text;
        hasReply = false;
      } else if (entry.type === "assistant_message") {
        lastAssistant = text;
        hasReply = true;
      }
    }
    return {
      first: clip(first, 800),
      lastUser: clip(lastUser, 600),
      lastAssistant: clip(lastAssistant, 1200),
      lastUserHasReply: hasReply,
    };
  } catch (error) {
    console.log(`[relay] 取上下文失败 ${agentId.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
    return empty;
  }
}

/** 从持久化 agent json 读原模型与当前状态：模型只用于任务书说明；status 用来证伪「停摆」（running=还在干活）。 */
function readAgentState(agentId: string): { model: string | null; status: string | null } {
  try {
    const root = join(homedir(), ".paseo", "agents");
    for (const sub of readdirSync(root)) {
      const path = join(root, sub, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const meta = JSON.parse(readFileSync(path, "utf8")) as {
        config?: { model?: string };
        runtimeInfo?: { model?: string };
        lastStatus?: string;
      };
      return {
        model: meta.config?.model ?? meta.runtimeInfo?.model ?? null,
        status: typeof meta.lastStatus === "string" ? meta.lastStatus : null,
      };
    }
  } catch {
    // 忽略：读不到只是少了说明与一层证伪，不影响接力主流程
  }
  return { model: null, status: null };
}

export function buildBrief(input: {
  title: string | null;
  cwd: string;
  fromProvider: string;
  fromModel: string | null;
  reason: string;
  ctx: ConversationContext;
}): string {
  return [
    "【自动接力】上一个会话停摆且未产出回复，现在由你接手，请从断点继续。",
    "",
    `原会话：${input.fromProvider}${input.fromModel ? `/${input.fromModel}` : ""}${input.title ? ` · ${input.title}` : ""}`,
    `停摆原因：${input.reason}`,
    `工作区：${input.cwd}（文件与进程都在这里，直接接着做，不要另起目录）`,
    "",
    `原始目标：${input.ctx.first || "（未取到，参考会话标题）"}`,
    `最后指令：${input.ctx.lastUser || "（未取到）"}`,
    `上一会话最后的进度：${input.ctx.lastAssistant || "（无）"}`,
    "",
    "要求：",
    "1. 先用一句话说明你接手了什么、断点在哪，不要重头重复已完成的改动；",
    "2. 从断点继续完成任务，必要时先读回文件确认当前状态；",
    "3. 完成后给出可验证的回执（改了哪些文件、跑了什么、结果如何）。",
  ].join("\n");
}

type PaseoAgentHandleLike = {
  id?: string;
  current?: () => { id?: string } | null;
  waitForFinish?: (timeoutMs?: number) => Promise<{ status: string; error?: string | null } | null>;
  archive?: () => Promise<unknown>;
};

/** 模型级失败（额度/限流/鉴权）特征：命中即判「进程活着但模型不可用」，接力要换下一个候选。 */
const MODEL_UNAVAILABLE_RE =
  /403|429|free quota|quota|insufficient balance|no resource package|rate limit|exhausted|add funds|use free tier|paid basis|余额不足|额度|鉴权|未授权/i;

/**
 * 探活：create 成功只代表进程起来了，模型可能秒回 403/429（这正是「接力给死模型」的来源）。
 * 等接力会话首轮，status==="error" 且错误命中模型级特征 → 判死；
 * idle/permission/timeout 或 waitForFinish 自身异常一律判活（fail-open，绝不误杀正在干活的会话）。
 */
async function probeRelayAlive(
  handle: PaseoAgentHandleLike,
  timeoutMs: number,
): Promise<{ alive: boolean; error: string | null }> {
  if (typeof handle.waitForFinish !== "function") return { alive: true, error: null };
  try {
    const result = await handle.waitForFinish(timeoutMs);
    if (result && result.status === "error" && MODEL_UNAVAILABLE_RE.test(String(result.error ?? ""))) {
      return { alive: false, error: result.error ?? "model unavailable" };
    }
    return { alive: true, error: null };
  } catch (error) {
    return { alive: true, error: (error as Error)?.message ?? String(error) };
  }
}

/** 尽力归档探活判死的会话，减少「死掉的 agent」堆积；失败忽略。 */
async function safeArchive(handle: PaseoAgentHandleLike): Promise<void> {
  try {
    if (typeof handle.archive === "function") await handle.archive();
  } catch {
    // 归档失败不影响接力主流程
  }
}

export interface TurnAfterInput {
  agent: {
    id: string;
    workspaceId: string | null;
    provider: string;
    cwd: string;
    title: string | null;
  };
  outcome: { kind: string; error?: { message?: string } };
  paseo: unknown;
  isCurrent?: () => boolean;
}

export async function handleTurnAfter(input: TurnAfterInput): Promise<void> {
  if (input.isCurrent && !input.isCurrent()) return;
  const cfg = readRelayConfig();
  if (!cfg.enabled) return;

  const observed = await observeTurn(input, cfg);
  if (input.isCurrent && !input.isCurrent()) return;

  // 熔断信号：真实轮次结果也要进账（探活只覆盖接力候选，覆盖不到用户自己开的会话）。
  // 只把「明确的模型级失败」记为失败；静默完成可能是纯工具轮，不据此开熔断，避免误伤。
  const agentModel = readAgentState(input.agent.id).model;
  if (
    input.outcome.kind === "failed" &&
    MODEL_UNAVAILABLE_RE.test(String(input.outcome.error?.message ?? ""))
  ) {
    const result = recordFailure(
      workflowRoot,
      input.agent.provider,
      agentModel ?? "",
      input.outcome.error?.message ?? "turn failed",
    );
    if (result?.opened) {
      console.log(
        `[relay] 熔断打开 ${input.agent.provider}/${agentModel ?? "?"}（${result.kind}，连续 ${result.failures} 次，至 ${result.openUntil}）`,
      );
    }
  } else if (input.outcome.kind === "completed" && observed.ctx.lastUserHasReply) {
    recordSuccess(workflowRoot, input.agent.provider, agentModel ?? "");
  }

  if (!observed.decision.relay) {
    if (observed.decision.kind) skipSilently(input, observed.decision);
    return;
  }

  // 静默失败必须复看：turn.after 常在用户下一条消息刚落盘的几十毫秒内触发，
  // 那一刻「末条用户消息后无回复」是正常中间态（2026-11-18 阿里云代金券那次误接力就是 88ms 竞态）。
  const graceMs = cfg.silentGraceMs ?? 45_000;
  if (observed.decision.kind === "silent" && graceMs > 0) {
    if (inFlight.has(input.agent.id)) return;
    inFlight.add(input.agent.id);
    console.log(
      `[relay] 静默候选 ${input.agent.id.slice(0, 8)}：先等 ${Math.round(graceMs / 1000)}s 复看，不立刻接力`,
    );
    const timer = setTimeout(() => {
      pendingGrace.delete(timer);
      if (input.isCurrent && !input.isCurrent()) {
        inFlight.delete(input.agent.id);
        return;
      }
      void recheckSilent(input, cfg).finally(() => inFlight.delete(input.agent.id));
    }, graceMs);
    timer.unref?.();
    pendingGrace.add(timer);
    return;
  }

  if (inFlight.has(input.agent.id)) return;
  inFlight.add(input.agent.id);
  try {
    await runRelay(input, cfg, observed.decision, observed.ctx, observed.mine);
  } finally {
    inFlight.delete(input.agent.id);
  }
}

/** 宽限窗口后复看一次：原会话出回复了、或状态仍是 running，就说明没停摆，直接放弃接力。 */
async function recheckSilent(input: TurnAfterInput, cfg: RelayConfig): Promise<void> {
  const observed = await observeTurn(input, cfg, "复看");
  if (input.isCurrent && !input.isCurrent()) return;
  const decision = observed.decision;
  if (!decision.relay) {
    skipSilently(input, { ...decision, reason: `宽限期内原会话已产出回复（复看：${decision.reason}）` });
    console.log(`[relay] 免接力 ${input.agent.id.slice(0, 8)}：宽限期内已产出回复`);
    return;
  }
  const state = readAgentState(input.agent.id);
  if (state.status === "running") {
    const reason = "复看时原会话 lastStatus=running（还在干活，不是停摆）";
    skipSilently(input, { ...decision, kind: "silent", reason });
    console.log(`[relay] 免接力 ${input.agent.id.slice(0, 8)}：${reason}`);
    return;
  }
  await runRelay(input, cfg, decision, observed.ctx, observed.mine);
}

/** 采集上下文 + 纯判定，并打一行观测回执；skipped 事件与是否接力由调用方决定。 */
async function observeTurn(input: TurnAfterInput, cfg: RelayConfig, tag = "观测") {
  const mine = readLedger().filter((record) => record.sourceAgentId === input.agent.id);
  const lastTs = mine.length ? Date.parse(mine[mine.length - 1].ts) : 0;
  const cooldownRemainingMs = lastTs ? cfg.cooldownMs - (Date.now() - lastTs) : 0;
  const ctx = await collectContext(input.paseo, input.agent.id);
  const decision = decideRelay({
    outcomeKind: input.outcome.kind,
    errorMessage:
      input.outcome.kind === "failed" ? input.outcome.error?.message ?? "turn 失败" : null,
    hasUserMessage: Boolean(ctx.lastUser),
    lastUserHasReply: ctx.lastUserHasReply,
    isRelayAgent: relayAgentIds.has(input.agent.id),
    relayCount: mine.length,
    cooldownRemainingMs,
    silentFailureEnabled: cfg.silentFailureEnabled,
    maxRelaysPerAgent: cfg.maxRelaysPerAgent,
  });
  console.log(
    `[relay] ${tag} ${input.agent.id.slice(0, 8)} outcome=${input.outcome.kind} 用户消息=${ctx.lastUser ? "有" : "无"} 末条后有回复=${ctx.lastUserHasReply} 已接力=${mine.length} 判定=${decision.relay ? "接力" : "跳过"}（${decision.reason}）`,
  );
  return { decision, ctx, mine };
}

function skipSilently(input: TurnAfterInput, decision: RelayDecision): void {
  if (!decision.kind) return;
  appendEvent(
    "relay.skipped",
    { agentId: input.agent.id, kind: decision.kind, reason: decision.reason },
    "plugin:relay",
  );
}

async function runRelay(
  input: TurnAfterInput,
  cfg: RelayConfig,
  decision: RelayDecision,
  ctx: ConversationContext,
  mine: RelayRecord[],
): Promise<void> {
  if (input.isCurrent && !input.isCurrent()) return;
  const fromModel = readAgentState(input.agent.id).model;
  const brief = buildBrief({
    title: input.agent.title,
    cwd: input.agent.cwd,
    fromProvider: input.agent.provider,
    fromModel,
    reason: decision.reason,
    ctx,
  });

  appendEvent(
    "relay.started",
    { agentId: input.agent.id, from: input.agent.provider, kind: decision.kind, reason: decision.reason },
    "plugin:relay",
  );
  console.log(`[relay] 接力 ${input.agent.id.slice(0, 8)}（${input.agent.provider}）：${decision.reason}`);

  if (cfg.dryRun) {
    appendEvent("relay.dry-run", { agentId: input.agent.id, brief }, "plugin:relay");
    console.log(`[relay] dryRun：将创建 ${cfg.candidates[0]?.provider}/${cfg.candidates[0]?.model}，未实际创建`);
    return;
  }

  // 目标顺序：健康选型 routeTask 在前（按额度/余额避开死模型，会读 routing.json 的耗尽兜底），
  // relay.json 静态候选作后备；统一去重并排除「刚失败/停摆的 provider」与「该原会话已接力用过的 provider」。
  type RelayTarget = { provider: string; model: string; mode?: string };
  const ordered: RelayTarget[] = [];
  try {
    const routed = routeTask(
      { title: input.agent.title ?? undefined, goal: brief },
      availableT1Models(),
      readQuotaState(),
      healthGate(workflowRoot),
    );
    if (routed?.provider && routed?.model) {
      ordered.push({ provider: routed.provider, model: routed.model, mode: routed.mode });
      console.log(`[relay] 健康选型 ${routed.provider}/${routed.model}（${routed.tier}）：${routed.reason}`);
    }
  } catch (error) {
    console.log(`[relay] 健康选型失败，退回静态候选：${(error as Error)?.message ?? error}`);
  }
  for (const candidate of cfg.candidates) {
    ordered.push({ provider: candidate.provider, model: candidate.model, mode: candidate.mode });
  }

  const used = new Set(mine.map((record) => record.provider));
  const seen = new Set<string>();
  const targets: RelayTarget[] = [];
  for (const target of ordered) {
    if (target.provider === input.agent.provider || used.has(target.provider)) continue;
    const key = `${target.provider}/${target.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isOpen(workflowRoot, target.provider, target.model)) {
      console.log(`[relay] 跳过熔断冷却中的 ${key}`);
      continue;
    }
    targets.push(target);
  }

  const probeMs = cfg.probeTimeoutMs ?? 25000;
  const MAX_ATTEMPTS = 3; // 一次接力最多探活 3 个候选，避免所有供应商都挂时连锁创建
  const tried: string[] = [];
  let aliveTarget: RelayTarget | null = null;
  let aliveRelayAgentId: string | null = null;
  let lastTarget: RelayTarget | null = null;

  for (const target of targets.slice(0, MAX_ATTEMPTS)) {
    if (input.isCurrent && !input.isCurrent()) return;
    lastTarget = target;
    const key = `${target.provider}/${target.model}`;
    tried.push(key);
    try {
      // PaseoApi 的 create 用高层参数：config.provider 是 "provider/model"，
      // 首条消息叫 prompt；走 workspace handle 才能把新会话放进原工作区。
      const common: Record<string, unknown> = {
        config: {
          provider: `${target.provider}/${target.model}`,
          modeId: target.mode ?? cfg.modeId,
        },
        prompt: brief,
      };
      const topLevelCreate = (input.paseo as {
        agents: { create: (options: Record<string, unknown>) => Promise<unknown> };
      }).agents.create;
      let handle: unknown;
      if (input.agent.workspaceId) {
        try {
          const workspace = (input.paseo as {
            workspaces: { ref: (id: string) => unknown };
          }).workspaces.ref(input.agent.workspaceId) as {
            agents: { create: (options: Record<string, unknown>) => Promise<unknown> };
          };
          handle = await workspace.agents.create(common);
        } catch (workspaceError) {
          if (input.isCurrent && !input.isCurrent()) return;
          console.log(
            `[relay] 原工作区不可用，退回默认工作区：${(workspaceError as Error)?.message ?? workspaceError}`,
          );
          handle = await topLevelCreate({ ...common, cwd: input.agent.cwd });
        }
      } else {
        handle = await topLevelCreate({ ...common, cwd: input.agent.cwd });
      }
      const created = handle as PaseoAgentHandleLike;
      const relayAgentId = created.id ?? created.current?.()?.id ?? null;
      if (relayAgentId) relayAgentIds.add(relayAgentId);
      if (input.isCurrent && !input.isCurrent()) {
        appendEvent("relay.stale", { agentId: input.agent.id, relayAgentId }, "plugin:relay");
        console.log(`[relay] 创建期间原会话进入新代际，停止后续探活/记账；已建会话 ${relayAgentId?.slice(0, 8) ?? "?"} 保留待核对`);
        return;
      }
      if (relayAgentId) relayAgentIds.add(relayAgentId);

      const probe = await probeRelayAlive(created, probeMs);      if (input.isCurrent && !input.isCurrent()) {
        appendEvent("relay.stale", { agentId: input.agent.id, relayAgentId, stage: "probe" }, "plugin:relay");
        return;
      }
      if (!probe.alive) {
        appendEvent(
          "relay.probe_dead",
          { agentId: input.agent.id, relayAgentId, provider: target.provider, model: target.model, error: probe.error },
          "plugin:relay",
        );
        console.log(`[relay] ${key} 探活判死（${(probe.error ?? "").slice(0, 120)}），换下一个候选`);
        recordFailure(workflowRoot, target.provider, target.model, probe.error ?? "probe dead");
        void safeArchive(created);
        continue;
      }

      aliveTarget = target;
      aliveRelayAgentId = relayAgentId;
      recordSuccess(workflowRoot, target.provider, target.model);
      break;
    } catch (error) {
      if (input.isCurrent && !input.isCurrent()) return;
      const message = (error as Error)?.message ?? String(error);
      appendEvent("relay.failed", { agentId: input.agent.id, provider: target.provider, error: message }, "plugin:relay");
      recordFailure(workflowRoot, target.provider, target.model, message);
      console.log(`[relay] ${target.provider} 创建失败，换下一个：${message}`);
    }
  }

  if (input.isCurrent && !input.isCurrent()) return;
  if (aliveTarget) {
    const record: RelayRecord = {
      ts: new Date().toISOString(),
      sourceAgentId: input.agent.id,
      kind: decision.kind as "failed" | "silent",
      reason: decision.reason,
      fromProvider: input.agent.provider,
      fromModel,
      provider: aliveTarget.provider,
      model: aliveTarget.model,
      relayAgentId: aliveRelayAgentId,
      ok: true,
    };
    appendLedger(record);
    appendEvent(
      "relay.done",
      { agentId: input.agent.id, relayAgentId: aliveRelayAgentId, provider: aliveTarget.provider, model: aliveTarget.model },
      "plugin:relay",
    );
    console.log(`[relay] 已创建接力会话 ${aliveRelayAgentId?.slice(0, 8) ?? "?"} → ${aliveTarget.provider}/${aliveTarget.model}`);
    return;
  }

  // 候选全部探活判死或创建失败：记一条 ok:false 账本（不再把模型级失败静默成成功），仍不连锁以防雪崩。
  const record: RelayRecord = {
    ts: new Date().toISOString(),
    sourceAgentId: input.agent.id,
    kind: decision.kind as "failed" | "silent",
    reason: decision.reason,
    fromProvider: input.agent.provider,
    fromModel,
    provider: lastTarget?.provider ?? "none",
    model: lastTarget?.model ?? "none",
    relayAgentId: null,
    ok: false,
    message: `候选探活全部失败：${tried.join(", ") || "无可试候选"}`,
  };
  appendLedger(record);
  appendEvent("relay.exhausted", { agentId: input.agent.id, tried }, "plugin:relay");
  console.log(`[relay] 候选都不可用，放弃接力（已记 ok:false 账本，已试：${tried.join(", ") || "无"}）`);
}

/** UI 用：接力开关状态 + 账本统计 + 最近一次接力结果。 */
export function getRelayStatus(): {
  enabled: boolean;
  dryRun: boolean;
  modeId: string;
  candidates: RelayCandidate[];
  totalRelays: number;
  lastRelay: (Pick<RelayRecord, "ts" | "kind" | "fromProvider" | "provider" | "model" | "ok" | "relayAgentId">) | null;
} {
  const cfg = readRelayConfig();
  const ledger = readLedger();
  const last = ledger.length ? ledger[ledger.length - 1] : null;
  return {
    enabled: cfg.enabled,
    dryRun: cfg.dryRun,
    modeId: cfg.modeId,
    candidates: cfg.candidates,
    totalRelays: ledger.length,
    lastRelay: last
      ? {
          ts: last.ts,
          kind: last.kind,
          fromProvider: last.fromProvider,
          provider: last.provider,
          model: last.model,
          ok: last.ok,
          relayAgentId: last.relayAgentId,
        }
      : null,
  };
}

/** UI 用：热改 relay.json 的 enabled / dryRun。候选、冷却、模式不动，改完下一次判定即生效。 */
export function setRelayOptions(patch: { enabled?: boolean; dryRun?: boolean }): void {
  const cfg = readRelayConfig();
  const next = {
    ...cfg,
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : cfg.enabled,
    dryRun: typeof patch.dryRun === "boolean" ? patch.dryRun : cfg.dryRun,
  };
  mkdirSync(workflowRoot, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`[relay] 配置热改 enabled=${next.enabled} dryRun=${next.dryRun}`);
}
