/**
 * 任务监控 / 会话导出 的进程内自检：不连宿主，用假 paseo 走真实代码路径，
 * 断言版式要素（轮次、进度、阻塞）和导出产物。跑法 `npx tsx bin/_smoke-monitor.ts`。
 */
import { buildMonitorSnapshot } from "../server/monitor";
import { exportSession } from "../server/share";
import { setGoal } from "../server/goals";
import { observeAttention } from "../server/attention";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` → ${detail}` : ""}`);
}

const AGENT = "smoke-monitor-1";
const BACKGROUND_AGENT = "smoke-monitor-background-2";
const refreshed: string[] = [];
const exportTimelineCalls: { direction?: string; limit?: number }[] = [];
let backgroundLoaded = false;
const backgroundDetail = {
  id: BACKGROUND_AGENT,
  title: "目录省略的后台监控会话",
  provider: "codebuddy-code",
  workspaceId: "ws-background",
  status: "idle",
  usage: { inputTokens: 7, outputTokens: 3, totalCostUsd: 0.01, contextWindowMaxTokens: 1000, contextWindowUsedTokens: 900 },
};

const paseo = {
  agents: {
    list: async () => ({
      entries: [
        {
          id: AGENT,
          title: "冒烟：任务监控",
          provider: "codebuddy-code/deepseek-v4.1-flash",
          workspaceId: "ws-1",
          status: "running",
          usage: { inputTokens: 12345, outputTokens: 6789, totalCostUsd: 0.42, contextWindowMaxTokens: 200000, contextWindowUsedTokens: 171000 },
          pendingPermissions: [{ id: "req-9", name: "Bash", kind: "tool", title: "执行 rm -rf", input: {} }],
        },
      ],
    }),
    ref: (id: string) => {
      if (id === BACKGROUND_AGENT) {
        return {
          current: () => backgroundLoaded ? backgroundDetail : null,
          refresh: async () => {
            refreshed.push(id);
            backgroundLoaded = true;
            return backgroundDetail;
          },
        };
      }
      return {
        current: () => ({ id, title: "冒烟：任务监控", provider: "codebuddy-code", status: "running" }),
        respondToPermission: async () => {},
        timeline: {
          refetch: async (options: { direction?: string; limit?: number }) => {
            exportTimelineCalls.push(options);
            if (options.direction !== "tail") throw new Error(`invalid direction: ${options.direction}`);
            return {
              items: [
                { type: "user_message", role: "user", text: "把面板做出来", createdAt: "2026-11-25T08:00:00Z" },
                { type: "assistant_message", role: "assistant", content: "好，先看 SDK" },
                { provider: "codebuddy-code", item: { type: "user_message", text: "真实包装：请导出" }, timestamp: "2026-11-25T08:01:00Z" },
                { provider: "codebuddy-code", item: { type: "assistant_message", text: "真实包装：马上导出" }, timestamp: "2026-11-25T08:01:01Z" },
                { provider: "codebuddy-code", item: { type: "tool_call", name: "other", detail: { type: "plain_text", label: "ToolSearch", text: "Found 1 tool" } }, timestamp: "2026-11-25T08:01:02Z" },
                { type: "tool_call", data: { name: "Edit", command: "改 monitor.ts" } },
                { type: "usage_updated", data: { inputTokens: 1 } },
                { type: "plugin", kind: "wf-question", data: { question: "要哪种？" } },
                "垃圾条目",
                null,
              ],
            };
          },
        },
      };
    },
  },
};

async function runChecks() {
  setGoal(AGENT, { objective: "复刻 Qoder 的任务监控与分享", maxTurns: 20 });

  const snap = await buildMonitorSnapshot(paseo, AGENT);
  check("指定 agent 始终保持会话模式", snap.scope === "agent", snap.scope);
  check("目标卡字段齐（objective/turns/maxTurns）", Boolean(snap.goal?.objective) && snap.goal?.maxTurns === 20, `${snap.goal?.turnsUsed}/${snap.goal?.maxTurns}`);
  check("进度要素齐（current/total/completed/blocked）", ["current", "total", "completed", "blocked", "allCompleted"].every(k => k in snap.progress), JSON.stringify(snap.progress));
  check("任务按状态排序且带编号", snap.tasks.length === 0 || (snap.tasks[0].no === 1 && snap.tasks.every((t, i) => t.no === i + 1)), `${snap.tasks.length} 条`);
  check("待批权限来自原生快照", snap.permits.some(p => (p as { requestId?: string }).requestId === "req-9"), `${snap.permits.length} 条`);
  check("上下文占用可算比例", snap.usage?.contextMax === 200000 && (snap.usage.contextUsed ?? 0) / snap.usage!.contextMax > 0.85, `${snap.usage?.contextUsed}/${snap.usage?.contextMax}`);

  observeAttention({ agentId: AGENT, active: true, reason: "permission", timestamp: "2026-11-25T11:12:00Z", title: "目录内待办" });
  observeAttention({ agentId: BACKGROUND_AGENT, active: true, reason: "finished", timestamp: "2026-11-25T11:12:01Z", title: "目录省略的后台待办" });

  const board = await buildMonitorSnapshot(paseo, "");
  check("空 agentId = 看板模式", board.scope === "board" && board.agent.title.startsWith("看板"), board.agent.title);
  check("看板合并目录遗漏的后台 attention", board.attentionItems.some(item => item.agentId === BACKGROUND_AGENT && item.status === "unseen"), `${board.attentionItems.length} 条`);
  check("目录缺少 attention 字段时不清除已持久化待办", board.attentionItems.some(item => item.agentId === AGENT && item.status === "unseen"), `${board.attentionItems.length} 条`);

  const background = await buildMonitorSnapshot(paseo, BACKGROUND_AGENT);
  check("指定后台 agent 从 ref 直取完整快照", background.agent.provider === "codebuddy-code" && background.usage?.contextMax === 1000 && refreshed.filter(id => id === BACKGROUND_AGENT).length === 1, `${background.agent.provider} ${background.usage?.contextUsed}/${background.usage?.contextMax} refresh=${refreshed.length}`);
  check("后台 agent 保留持久化 attention", background.attention?.agentId === BACKGROUND_AGENT && background.attention.status === "unseen", background.attention?.status ?? "null");

  const md = await exportSession(paseo, { agentId: AGENT, format: "md" });
  check("导出请求使用宿主支持的 tail 方向", exportTimelineCalls[0]?.direction === "tail" && exportTimelineCalls[0]?.limit === 200, JSON.stringify(exportTimelineCalls[0]));
  check("导出 Markdown 落盘", md.ok === true && Boolean(md.path) && existsSync(md.path!), md.message);
  const body = md.path ? readFileSync(md.path, "utf-8") : "";
  check("导出解开真实 provider 包装并保留角色", body.includes("我 · `user_message`") && body.includes("助手 · `assistant_message`") && body.includes("ToolSearch: Found 1 tool") && !body.includes('"provider":"codebuddy-code"'), `${md.rows} 条`);
  check("导出跳过 usage 噪音、保留工具详情", body.includes("Edit: tool_call: 改 monitor.ts") && !body.includes("usage_updated"), `${md.rows} 条`);
  check("导出条数=可渲染条数", md.rows === 7, String(md.rows));

  const html = await exportSession(paseo, { agentId: AGENT, format: "html" });
  check("导出 HTML 带样式与转义", html.ok && html.text!.includes("<section>") && !html.text!.includes("<script>"), html.message);

  const preview = await exportSession(paseo, { agentId: AGENT, format: "json", save: false });
  check("save:false 只预览不落盘", preview.ok && !preview.path && preview.text!.startsWith("{"), `${preview.rows} 条`);

  const empty = await exportSession({ agents: { ref: () => ({ timeline: { refetch: async () => ({ items: [] }) }, current: () => ({}) }) } }, { agentId: "x", format: "md" });
  check("空时间线如实说没东西可导", empty.ok === false && empty.message.includes("没东西可导"), empty.message);

  const noApi = await exportSession({ agents: {} }, { agentId: "x", format: "md" });
  check("宿主不给时间线接口时降级", noApi.ok === false && noApi.message.includes("读不到时间线"), noApi.message);

  console.log(`\n合计 ${pass} 通过 / ${fail} 失败`);
  console.log(`导出样例目录：C:\\Users\\<user>\\.paseo\\workflow\\share`);
  process.exitCode = fail ? 1 : 0;
}

/** 本自检会往真实 goals.json 写 smoke-monitor-1；开跑备份、结束还原，避免污染。 */
async function main() {
  const goalsPath = join(homedir(), ".paseo", "workflow", "goals.json");
  const before = existsSync(goalsPath) ? readFileSync(goalsPath, "utf8") : null;
  try {
    await runChecks();
  } finally {
    if (before === null) rmSync(goalsPath, { force: true });
    else writeFileSync(goalsPath, before, "utf8");
  }
}

main();
