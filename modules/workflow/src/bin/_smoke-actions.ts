import { buildErrorCards, classifyError } from "../shared/actions";
import { buildQuotaReport, QUOTA_STALE_MS } from "../shared/quota-report";
import { beepWavBase64 } from "../shared/audio";
import { chooseRelayTarget, performAgentAction } from "../server/actions";
import { localQuotaUsageSource } from "../server/usage-source";
import { createAttentionStore } from "../server/attention";
import { attentionKeyOf } from "../shared/attention";
import { join } from "node:path";

let passed = 0;
function check(name: string, ok: unknown) {
  if (ok !== true) throw new Error(`FAIL ${name}`);
  passed++;
  console.log(`PASS ${name}`);
}

async function main() {
  check("轮次错误优先归类", classifyError("maxTurns reached; force pause")?.key === "turn_limit");
  check("额度错误有换模型主按钮", classifyError("HTTP 429 insufficient credits")?.actions[0]?.kind === "switch");
  check("鉴权错误先重载", classifyError("401 unauthorized api key")?.actions[0]?.kind === "reload");
  check("网络错误可原样重试", classifyError("fetch failed ECONNRESET")?.actions[0]?.kind === "retry");
  check("未知错误不瞎归因", classifyError("something odd") === null);
  const over = buildErrorCards({ goal: { status: "active", turnsUsed: 20, maxTurns: 20, overLimit: true } });
  check("超预算出追加轮次卡", over[0]?.key === "turn_limit" && over[0]?.actions[0]?.kind === "goal_extend" && over[0]?.actions[1]?.kind === "goal_complete");
  check("手动 blocked 不冒充超预算", buildErrorCards({ goal: { status: "blocked", turnsUsed: 2, maxTurns: 20, overLimit: false } }).length === 0);
  const quota = buildErrorCards({ status: "idle", activeTurn: false, quota: { exhausted: true, detail: "基础 0/500" } });
  check("空闲且免费耗尽才提醒", quota[0]?.key === "quota_water");
  check("运行中不弹额度水位卡", buildErrorCards({ status: "running", activeTurn: true, quota: { exhausted: true } }).length === 0);
  check("错误优先且最多两张", buildErrorCards({ lastError: "429 quota", status: "idle", quota: { exhausted: true } }).length === 1);

  const now = Date.now();
  const cb = { fetchedAt: now, groups: [
    { name: "套餐基础积分", kind: "plan_base", total: 500, remain: 0 },
    { name: "套餐赠送积分", kind: "plan_bonus", total: 0, remain: 0 },
    { name: "平台奖励积分", kind: "benefit", total: 2964, remain: 559.77 },
  ] };
  const cbReport = buildQuotaReport("codebuddy-code", cb, now);
  check("基础耗尽但总余额仍展示", cbReport.status === "available" && cbReport.windows[0]?.tone === "danger" && cbReport.balances.some(b => b.remaining === 559.77));
  check("零总量占位不当窗口", cbReport.status === "available" && cbReport.windows.length === 1 && cbReport.balances.length === 3);
  const reordered = buildQuotaReport("codebuddy-code", { ...cb, groups: [...cb.groups].reverse() }, now);
  check("额度 ID 不随分组顺序漂移", cbReport.status === "available" && reordered.status === "available" && JSON.stringify(cbReport.windows.map(x => x.id).sort()) === JSON.stringify(reordered.windows.map(x => x.id).sort()) && JSON.stringify(cbReport.balances.map(x => x.id).sort()) === JSON.stringify(reordered.balances.map(x => x.id).sort()));
  const wbReport = buildQuotaReport("workbuddy", { fetchedAt: now, data: { plan: "Free", groups: [{ name: "Plan Base Credits", total: 100, remain: 30 }] } }, now);
  check("workbuddy 嵌套结构可读", wbReport.status === "available" && wbReport.windows[0]?.usedPct === 70 && wbReport.planLabel === "Free");
  check("过期缓存显示 expired", buildQuotaReport("codebuddy-code", { ...cb, fetchedAt: now - QUOTA_STALE_MS }, now).status === "unavailable");
  check("未来时间戳不冒充新鲜", buildQuotaReport("codebuddy-code", { ...cb, fetchedAt: now + 120_000 }, now).status === "unavailable");
  check("坏数字不制造余额", buildQuotaReport("codebuddy-code", { fetchedAt: now, groups: [{ name: "基础", total: "500", remain: 0 }] }, now).status === "unavailable");
  const source = localQuotaUsageSource();
  const cbAccounts = await source.discover({ kind: "session", provider: "codebuddy-code/hy4free" } as never);
  const wbAccounts = await source.discover({ kind: "session", provider: "workbuddy/minimax" } as never);
  const otherAccounts = await source.discover({ kind: "session", provider: "codex/gpt" } as never);
  check("session 用量源只返回对应账户", cbAccounts.length === 1 && cbAccounts[0]?.key === "codebuddy-code" && wbAccounts.length === 1 && wbAccounts[0]?.key === "workbuddy" && otherAccounts.length === 0);

  const permission = { agentId: "a1", active: true, turnId: "t1", reason: "permission", timestamp: "2026-11-25T09:00:00Z", title: "审批会话" };
  const attentionPath = join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".paseo", "workflow", "attention-test.json");
  const attentionStore = createAttentionStore(attentionPath);
  const entered = attentionStore.observe(permission);
  check("attention 进入只通知一次", entered.shouldNotify && entered.attention?.status === "unseen" && attentionKeyOf(permission) === entered.attention?.key);
  check("同一 attention 重放不通知", !attentionStore.observe(permission).shouldNotify);
  const staleSeen = attentionStore.seen("a1", "old-key");
  check("旧卡片不能误确认新待办", !staleSeen.ok && staleSeen.attention?.status === "unseen");
  const seen = attentionStore.seen("a1", entered.attention!.key);
  check("已见状态写入并可读回", seen.ok && seen.attention?.status === "seen" && Boolean(seen.attention?.seenAt));
  const reopened = createAttentionStore(attentionPath);
  check("重启后保持已见且不重新响铃", reopened.get("a1")?.status === "seen" && !reopened.observe(permission).shouldNotify);
  const cleared = reopened.observe({ agentId: "a1", active: false });
  check("原生解除后记录 cleared", cleared.attention?.status === "cleared" && !cleared.attention.active);
  const nextPermission = reopened.observe({ ...permission, turnId: "t2", timestamp: "2026-11-25T09:05:00Z" });
  check("新一轮待办重新进入 unseen", nextPermission.shouldNotify && nextPermission.attention?.status === "unseen" && nextPermission.attention?.key !== entered.attention?.key);

  const wav = beepWavBase64();
  const bytes = Buffer.from(wav, "base64");
  check("提示音不依赖浏览器或 Node 编码且 WAV 头正确", bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WAVE" && bytes.readUInt32LE(24) === 8000);

  const runId = Date.now().toString();
  const requestId = (name: string) => `${name}-${runId}`;
  let sent = "";
  let sends = 0;
  let sendOptions: { messageId?: string } | undefined;
  let refreshed = 0;
  const retryHandle = {
    current: () => ({ activeTurn: { id: "turn-1" } }),
    refresh: () => { refreshed++; },
    send: async (text: string, options?: { messageId?: string }) => { sent = text; sends++; sendOptions = options; },
    timeline: { refetch: async () => ({ items: [
      { item: { type: "user_message", data: { text: "第一条" } } },
      { item: { type: "assistant_message", data: { text: "回复" } } },
      { item: { type: "user_message", data: { text: "最后一条" } } },
    ] }) },
  };
  const retryRequest = requestId("retry");
  const retried = await performAgentAction({ agents: { ref: () => retryHandle } }, { agentId: "a", action: "retry", requestId: retryRequest });
  check("重试取最后一条用户消息", retried.ok && sent === "最后一条" && refreshed === 1 && sendOptions?.messageId === retryRequest);
  const duplicate = await performAgentAction({ agents: { ref: () => retryHandle } }, { agentId: "a", action: "retry", requestId: retryRequest });
  check("同一 requestId 重放不重复发送", duplicate.ok && sends === 1 && duplicate.message.includes("同一请求已执行"));
  const emptyRetry = await performAgentAction({ agents: { ref: () => ({ ...retryHandle, timeline: { refetch: async () => ({ items: [] }) } }) } }, { agentId: "a", action: "retry", requestId: requestId("retry-empty") });
  check("没有原文拒绝盲重试", !emptyRetry.ok && sends === 1);
  const uncertain = await performAgentAction({ agents: { ref: () => ({ ...retryHandle, send: async () => { throw new Error("socket closed"); } }) } }, { agentId: "a", action: "retry", requestId: requestId("retry-unknown") });
  check("发送超时先读回运行态而不是重发", uncertain.ok && uncertain.message.includes("没有重复发送"));
  let quietSends = 0;
  let quietStatus = "idle";
  const quietHandle = {
    current: () => ({ status: quietStatus, activeTurn: quietStatus === "running" ? { id: "turn-quiet" } : null }),
    refresh: async () => undefined,
    send: async () => { quietSends++; },
    timeline: { refetch: async () => ({ items: [{ type: "user_message", text: "静默重试" }] }) },
  };
  const quietPaseo = { agents: { ref: () => quietHandle } };
  const quietRequest = requestId("retry-quiet");
  const quietFirst = await performAgentAction(quietPaseo, { agentId: "a", action: "retry", requestId: quietRequest });
  check("send 回报成功但尚未运行不写确定回执", !quietFirst.ok && quietSends === 1);
  quietStatus = "running";
  const quietReplay = await performAgentAction(quietPaseo, { agentId: "a", action: "retry", requestId: quietRequest });
  check("未确定回执后续可对账且仍不重发", quietReplay.ok && quietSends === 1 && quietReplay.message.includes("没有重复发送"));
  let reloaded = 0;
  const reloadedResult = await performAgentAction({ agents: { ref: () => ({ current: () => ({ status: "idle" }), reload: async () => { reloaded++; } }) } }, { agentId: "a", action: "reload", requestId: requestId("reload") });
  check("重载动作有快照回执", reloadedResult.ok && reloaded === 1);
  const archiveNoReceipt = await performAgentAction({ agents: { ref: () => ({ current: () => ({}), archive: async () => null }) } }, { agentId: "a", action: "archive", requestId: requestId("archive-empty") });
  check("归档无回执不谎报成功", !archiveNoReceipt.ok);
  const archived = await performAgentAction({ agents: { ref: () => ({ current: () => ({}), archive: async () => ({ archivedAt: "2026-11-25T08:00:00Z" }) }) } }, { agentId: "a", action: "archive", requestId: requestId("archive-ok") });
  check("归档回执可验证", archived.ok);
  const created: { options: Record<string, unknown> | null } = { options: null };
  const sourceHandle = {
    current: () => ({ provider: "codebuddy-code", workspaceId: "w1", cwd: "C:\\work", title: "测试" }),
    refresh: async () => undefined,
    timeline: { refetch: async () => ({ items: [{ type: "user_message", text: "继续做" }, { type: "assistant_message", text: "做到这里" }] }) },
  };
  const switchRequest = requestId("switch");
  const switched = await performAgentAction({
    agents: { ref: () => sourceHandle },
    workspaces: { ref: () => ({ create: async (options: Record<string, unknown>) => { created.options = options; return { id: "new-agent" }; } }) },
  }, { agentId: "a", action: "switch", requestId: switchRequest, provider: "workbuddy", model: "minimax" });
  check("换模型复用原工作区并带断点与幂等键", switched.ok && String(created.options?.prompt).includes("做到这里") && JSON.stringify(created.options?.config).includes("workbuddy/minimax") && created.options?.idempotencyKey === switchRequest);
  const noContext = await performAgentAction({ agents: { ref: () => ({ ...sourceHandle, timeline: { refetch: async () => ({ items: [] }) } }) }, workspaces: { ref: () => ({ create: async () => { throw new Error("不该创建"); } }) } }, { agentId: "a", action: "switch", requestId: requestId("switch-empty"), provider: "workbuddy", model: "minimax" });
  check("无上下文拒绝空接力", !noContext.ok);
  const routing = {
    workbuddyHasAny: true,
    config: {
      "codebuddy-code": { freeModels: ["hy4free"], nextProvider: "workbuddy", fallback: { provider: "codebuddy-code", model: "deepseek-v4.1-flash" } },
      workbuddy: { freeModels: ["minimax", "codebuddy"], nextProvider: null, fallback: { provider: "workbuddy", model: "minimax" } },
    },
  };
  const crossProvider = chooseRelayTarget({ agentId: "a", action: "switch", requestId: "r" }, "codebuddy-code/hy4free", routing);
  check("自动跨 provider 使用 workbuddy 首个免费模型", crossProvider?.provider === "workbuddy" && crossProvider.model === "minimax");
  const sameProvider = chooseRelayTarget({ agentId: "a", action: "switch", requestId: "r" }, "workbuddy/codebuddy", routing);
  check("workbuddy 降级不串到 codebuddy 模型", sameProvider?.provider === "workbuddy" && sameProvider.model === "minimax");
  console.log(`\n${passed}/${passed} passed`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
