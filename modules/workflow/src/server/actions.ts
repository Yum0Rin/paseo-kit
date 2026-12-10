import { appendEvent, readEvents } from "./store";
import { collectContext, buildBrief } from "./relay";
import { getGoal, setGoal } from "./goals";
import { readQuotaState } from "./quota.mjs";
import type { ActKind } from "../shared/actions";

type Handle = {
  current?: () => Record<string, unknown> | null;
  refresh?: () => Promise<unknown> | unknown;
  send?: (text: string, options?: { messageId?: string }) => Promise<void>;
  reload?: (options?: { requestId?: string }) => Promise<unknown>;
  archive?: () => Promise<{ archivedAt?: string } | null>;
  timeline?: { refetch?: (options: Record<string, unknown>) => Promise<unknown> };
};

type CreateApi = {
  create?: (options: Record<string, unknown>) => Promise<unknown>;
};

type ActionResult = { ok: boolean; message: string };
type InternalActionResult = ActionResult & { uncertain?: boolean };
type Receipt = ActionResult & { requestId: string };
const inFlight = new Map<string, Promise<ActionResult>>();

function agentHandle(paseo: unknown, agentId: string): Handle {
  const handle = (paseo as { agents?: { ref?: (id: string) => unknown } })?.agents?.ref?.(agentId);
  return (handle ?? {}) as Handle;
}

function textOf(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const item = value as Record<string, unknown>;
  const data = (item.data ?? item.payload ?? {}) as Record<string, unknown>;
  return String(item.text ?? data.text ?? item.content ?? data.content ?? item.message ?? data.message ?? "").trim();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createdId(created: unknown): string | null {
  if (!created || typeof created !== "object") return null;
  const value = created as { id?: unknown; current?: () => { id?: string } | null };
  return typeof value.id === "string" ? value.id : value.current?.()?.id ?? null;
}

function priorReceipt(requestId: string): Receipt | null {
  const events = readEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "session.action_receipt" && event.data.requestId === requestId) return event.data.result as Receipt;
  }
  return null;
}

function hasStarted(requestId: string): boolean {
  return readEvents().some(event => event.type === "session.action_started" && event.data.requestId === requestId);
}

async function reconcileUnknown(handle: Handle, action: ActKind): Promise<ActionResult> {
  await Promise.resolve(handle.refresh?.()).catch(() => undefined);
  const snapshot = handle.current?.();
  if (action === "retry" && (snapshot?.activeTurn || snapshot?.status === "running")) {
    return { ok: true, message: "上次请求回报超时，但读回确认会话已进入运行态；按已送达处理，没有重复发送" };
  }
  return { ok: false, message: "上次请求结果未知：可能已送达，也可能没有。请先回会话核对；同一 requestId 不会自动重发" };
}

export type ActionInput = {
  agentId: string;
  action: ActKind;
  requestId: string;
  note?: string;
  provider?: string;
  model?: string;
};

async function retryTurn(paseo: unknown, input: ActionInput): Promise<InternalActionResult> {
  const handle = agentHandle(paseo, input.agentId);
  if (!handle.timeline?.refetch || !handle.send) return { ok: false, message: "这个 Paseo 版本不支持取原文或重发，去会话里手动重试" };
  const payload = await Promise.race([
    handle.timeline.refetch({ direction: "tail", limit: 80 }),
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("读取上一条消息超时")), 8_000);
      timer.unref?.();
    }),
  ]);
  const bag = payload as { items?: unknown[]; entries?: unknown[] } | null;
  const rows = bag?.items ?? bag?.entries ?? [];
  let prompt = "";
  for (const row of rows) {
    const item = ((row as { item?: unknown })?.item ?? row) as Record<string, unknown>;
    if (item?.type === "user_message") prompt = textOf(item) || prompt;
  }
  if (!prompt) return { ok: false, message: "没找到上一条用户消息，可能这个 provider 不回传历史；请在输入框重发" };
  if (prompt.length > 12_000) return { ok: false, message: "上一条消息超过 12k 字符，避免误发大段内容，请在输入框确认后重发" };
  await handle.send(prompt, { messageId: input.requestId });
  appendEvent("session.retried", { agentId: input.agentId, requestId: input.requestId, chars: prompt.length }, "user:monitor");
  await Promise.resolve(handle.refresh?.()).catch(() => undefined);
  const snapshot = handle.current?.();
  if (!snapshot?.activeTurn && snapshot?.status !== "running") {
    return { ok: false, uncertain: true, message: "重发已送出，但快照还没进入运行态；请回会话确认，别连续重复发送" };
  }
  return { ok: true, message: `已重发上一条消息（${prompt.length} 字符），并确认会话进入运行态` };
}

function extendGoal(agentId: string): ActionResult {
  const goal = getGoal(agentId);
  if (!goal) return { ok: false, message: "这个会话没有目标预算，先设目标再追加轮次" };
  const base = goal.maxTurns == null ? goal.turnsUsed : Math.max(goal.maxTurns, goal.turnsUsed);
  const maxTurns = base + 5;
  const result = setGoal(agentId, { maxTurns, status: "active" });
  const readback = getGoal(agentId);
  return readback?.maxTurns === maxTurns && readback.status === "active"
    ? { ok: true, message: `已读回确认：预算 ${readback.turnsUsed}/${maxTurns} 轮，目标恢复进行中` }
    : { ...result, ok: false, message: "追加轮次已写入但读回不一致，请刷新面板确认" };
}

function completeGoal(agentId: string): ActionResult {
  const goal = getGoal(agentId);
  if (!goal) return { ok: false, message: "这个会话没有目标，不用标记完成" };
  setGoal(agentId, { status: "complete" });
  const readback = getGoal(agentId);
  return readback?.status === "complete"
    ? { ok: true, message: "已读回确认：目标状态为完成（会话本身仍保留）" }
    : { ok: false, message: "目标状态已写入但读回不一致，请刷新确认" };
}

type QuotaRouting = {
  config: Record<string, { freeModels: string[]; nextProvider: string | null; fallback: { provider: string; model: string; tier?: string } }>;
  workbuddyHasAny: boolean | null;
};

export function chooseRelayTarget(input: ActionInput, currentProvider: string, quota: QuotaRouting) {
  const key = currentProvider.startsWith("codebuddy") ? "codebuddy-code" : currentProvider.startsWith("workbuddy") ? "workbuddy" : null;
  if (input.provider && input.model) return { provider: input.provider, model: input.model, tier: "manual" };
  if (!key) return null;
  const cfg = quota.config[key];
  if (key === "codebuddy-code" && cfg.nextProvider === "workbuddy" && quota.workbuddyHasAny) {
    return { provider: "workbuddy", model: quota.config.workbuddy.freeModels[0] || "minimax", tier: "free" };
  }
  return { ...cfg.fallback, tier: cfg.fallback.tier ?? "fallback" };
}

function relayTarget(input: ActionInput, currentProvider: string) {
  return chooseRelayTarget(input, currentProvider, readQuotaState() as QuotaRouting);
}

async function switchAndContinue(paseo: unknown, input: ActionInput): Promise<InternalActionResult> {
  const handle = agentHandle(paseo, input.agentId);
  await Promise.resolve(handle.refresh?.());
  const snapshot = handle.current?.() ?? {};
  const currentProvider = String(snapshot.provider ?? "");
  const target = relayTarget(input, currentProvider);
  if (!target) return { ok: false, message: "没有可用的降级映射；请在 /wf-relay 查看接力配置或手动新建会话" };
  const ctx = await collectContext(paseo, input.agentId);
  if (!ctx.first && !ctx.lastUser && !ctx.lastAssistant) {
    return { ok: false, message: "读不到原会话正文，拒绝凭空新建空接力会话；请手动复制目标后新建" };
  }
  const workspaceId = String(snapshot.workspaceId ?? "");
  const slash = currentProvider.indexOf("/");
  const brief = buildBrief({
    title: typeof snapshot.title === "string" ? snapshot.title : null,
    cwd: String(snapshot.cwd ?? ""),
    fromProvider: slash >= 0 ? currentProvider.slice(0, slash) : currentProvider,
    fromModel: slash >= 0 ? currentProvider.slice(slash + 1) : String((snapshot.runtimeInfo as { model?: string } | null)?.model ?? ""),
    reason: input.note || "用户在任务监控里选择换模型续跑",
    ctx,
  });
  const common = { idempotencyKey: input.requestId, config: { provider: `${target.provider}/${target.model}` }, prompt: brief };
  let created: unknown;
  if (workspaceId) {
    const workspace = (paseo as { workspaces?: { ref?: (id: string) => CreateApi } })?.workspaces?.ref?.(workspaceId);
    if (!workspace?.create) return { ok: false, message: "当前版本不能在原工作区创建会话，请手动新建" };
    created = await workspace.create(common);
  } else {
    const create = (paseo as { agents?: CreateApi })?.agents?.create;
    if (!create) return { ok: false, message: "当前版本没有创建会话接口" };
    created = await create({ ...common, cwd: String(snapshot.cwd ?? "") });
  }
  const agentId = createdId(created);
  appendEvent("session.continued", { fromAgentId: input.agentId, agentId, requestId: input.requestId, ...target }, "user:monitor");
  if (!agentId) return { ok: false, uncertain: true, message: "创建请求已返回但没有新 agentId；请回工作区核对，同一 requestId 不会重复创建" };
  return { ok: true, message: `已在${workspaceId ? "原工作区" : "默认工作区"}新建 ${target.provider}/${target.model} 接力会话 ${agentId.slice(0, 8)}` };
}

async function executeAction(paseo: unknown, input: ActionInput): Promise<InternalActionResult> {
  const handle = agentHandle(paseo, input.agentId);
  if (!handle.current && input.action !== "goal_extend" && input.action !== "goal_complete") return { ok: false, message: "找不到这个会话，可能已归档" };
  if (input.action === "goal_extend") return extendGoal(input.agentId);
  if (input.action === "goal_complete") return completeGoal(input.agentId);
  if (input.action === "retry") return retryTurn(paseo, input);
  if (input.action === "switch") return switchAndContinue(paseo, input);
  if (input.action === "reload") {
    if (!handle.reload) return { ok: false, message: "这个 Paseo 版本不支持重载会话" };
    await handle.reload({ requestId: input.requestId });
    await Promise.resolve(handle.refresh?.()).catch(() => undefined);
    const snapshot = handle.current?.();
    if (!snapshot || !["idle", "initializing", "running"].includes(String(snapshot.status))) {
      return { ok: false, uncertain: true, message: "重载请求已返回，但读回快照不可用；请回会话确认，别连续重载" };
    }
    appendEvent("session.reloaded", { agentId: input.agentId, requestId: input.requestId, status: snapshot.status }, "user:monitor");
    return { ok: true, message: `已重载并读回确认：会话状态 ${String(snapshot.status)}；回会话确认登录/权限模式` };
  }
  if (input.action === "archive") {
    if (!handle.archive) return { ok: false, message: "这个 Paseo 版本不支持归档会话" };
    const result = await handle.archive();
    if (!result?.archivedAt) return { ok: false, uncertain: true, message: "归档请求已发送但没有 archivedAt 回执，请回会话确认" };
    appendEvent("session.archived", { agentId: input.agentId, requestId: input.requestId, archivedAt: result.archivedAt }, "user:monitor");
    return { ok: true, message: `已归档（${result.archivedAt}），会话内容仍保留` };
  }
  return { ok: false, message: "不支持的动作" };
}

async function runReceiptedAction(paseo: unknown, input: ActionInput): Promise<ActionResult> {
  const prior = priorReceipt(input.requestId);
  if (prior) return { ...prior, message: `同一请求已执行：${prior.message}` };
  const handle = agentHandle(paseo, input.agentId);
  if (hasStarted(input.requestId)) return reconcileUnknown(handle, input.action);
  appendEvent("session.action_started", { requestId: input.requestId, agentId: input.agentId, action: input.action }, "user:monitor");
  try {
    const result = await executeAction(paseo, input);
    if (!result.uncertain) {
      appendEvent("session.action_receipt", { requestId: input.requestId, agentId: input.agentId, action: input.action, result }, "user:monitor");
    }
    return { ok: result.ok, message: result.message };
  } catch (error) {
    appendEvent("session.action_failed", { requestId: input.requestId, agentId: input.agentId, action: input.action, error: errorText(error) }, "user:monitor");
    if (input.action === "retry" || input.action === "switch") return reconcileUnknown(handle, input.action);
    return { ok: false, message: `动作失败：${errorText(error)}` };
  }
}

export async function performAgentAction(paseo: unknown, input: ActionInput): Promise<ActionResult> {
  if (!input.requestId) return { ok: false, message: "缺少 requestId，拒绝执行无法去重的动作" };
  const active = inFlight.get(input.requestId);
  if (active) return active;
  const task = runReceiptedAction(paseo, input);
  inFlight.set(input.requestId, task);
  try {
    return await task;
  } finally {
    inFlight.delete(input.requestId);
  }
}
