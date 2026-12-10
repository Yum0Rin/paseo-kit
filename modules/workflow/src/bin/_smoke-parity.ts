import { ask, answerQuestion, listQuestions, listAnswers, disposeQuestions } from "../server/questions";
import { setGoal, recordTurn, listGoals } from "../server/goals";
import { inspectCapabilities, recordSkillUse } from "../server/capabilities";
import { listPendingPermits, decidePermit, rememberPermission } from "../server/permits";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const fakePaseo = {
  agents: {
    ref: () => ({
      commands: async () => ({ commands: [{ name: "explainer", description: "科普页" }, { name: "wf-help" }], skills: ["/classnote"] }),
      send: async () => {},
    }),
  },
};

async function runChecks() {
  const askedAt = Date.now();
  const waiting = ask({
    question: "冒烟：这个提问卡能不能被面板看到并回答？",
    header: "冒烟",
    options: [
      { label: "能看到 (推荐)", description: "面板出现提问卡" },
      { label: "看不到" },
    ],
    agentId: "smoke-agent-1",
    provider: "qodercn",
    agentTitle: "冒烟会话",
    timeoutMin: 1,
  });
  const shown = listQuestions();
  console.log("1) 待答数量 =", shown.length, "| 卡片字段 =", JSON.stringify(shown[0]?.options?.map((o) => o.label)), "| 剩余", shown[0]?.secondsLeft, "s");
  console.log("2) 多选攒选 =", JSON.stringify(answerQuestion(shown[0].id, { label: "能看到 (推荐)", append: true })));
  console.log("3) 回答 =", (await waiting).text, "| 回答后待答 =", listQuestions().length);
  console.log("4) 空 ID 回答 =", JSON.stringify(answerQuestion("nope", { text: "x" })).slice(0, 80));
  console.log("5) 历史 =", listAnswers().length, "条");

  const responded: string[] = [];
  const refreshed: string[] = [];
  const snapshots = new Map<string, Record<string, unknown>>([
    ["smoke-agent-2", { id: "smoke-agent-2", title: "插件工具会话", provider: "codebuddy-code", pendingPermissions: [{ id: "req-1", name: "wf_ask", kind: "other", title: "调用插件工具 wf_ask", actions: [{ id: "always", label: "始终允许", behavior: "allow" }] }] }],
    ["smoke-agent-3", { id: "smoke-agent-3", title: "命令会话", provider: "qodercn", pendingPermissions: [{ id: "req-2", name: "Bash", kind: "tool", description: "打印合成标识" }] }],
    ["smoke-agent-4", { id: "smoke-agent-4", title: null, provider: "glm", pendingPermissions: [] }],
    ["smoke-background-5", { id: "smoke-background-5", title: "目录省略的后台会话", provider: "glm", pendingPermissions: [{ id: "req-3", name: "Bash", kind: "tool", description: "合成后台权限" }] }],
  ]);
  const fakePaseo2 = {
    agents: {
      list: async () => ({ entries: [...snapshots.values()].filter(({ id }) => id !== "smoke-background-5").map(({ id, provider }) => ({ id, provider, requiresAttention: false })) }),
      ref: (id: string) => {
        let loaded = false;
        return {
          current: () => loaded ? snapshots.get(id) : null,
          refresh: async () => { loaded = true; refreshed.push(id); return snapshots.get(id); },
          respondToPermission: async (o: { requestId: string }) => {
            responded.push(`${id}:${o.requestId}`);
            const snapshot = snapshots.get(id);
            if (snapshot) snapshot.pendingPermissions = (snapshot.pendingPermissions as Array<{ id: string }>).filter((req) => req.id !== o.requestId);
          },
        };
      },
    },
  };
  rememberPermission("smoke-agent-2", "req-1");
  rememberPermission("smoke-agent-3", "req-2");
  rememberPermission("smoke-background-5", "req-3");
  const rows = await listPendingPermits(fakePaseo2);
  console.log("12) 审批收件箱 =", rows.map((r) => `${r.agentId}/${r.requestId}/${r.name}/${r.kind}/plugin=${r.pluginTool}/act=${r.actions?.length ?? 0}`));
  console.log("13) 摘要不带权限；目录遗漏 agent 仍按事件直刷 =", rows.length === 3 && rows.some((row) => row.agentId === "smoke-background-5") && refreshed.filter((id) => id === "smoke-background-5").length === 1);
  const a = await decidePermit(fakePaseo2, { agentId: "smoke-agent-2", requestId: "req-1", decision: "allow" });
  const d = await decidePermit(fakePaseo2, { agentId: "smoke-agent-3", requestId: "req-2", decision: "deny", note: "合成拒绝" });
  const b = await decidePermit(fakePaseo2, { agentId: "smoke-background-5", requestId: "req-3", decision: "deny", note: "合成后台拒绝" });
  console.log("14) 发出的原生响应 =", responded, "| 仅一次 =", responded.length === 3);
  console.log("15) 回执 =", a.message, "|", d.message, "|", b.message, "| 审批后待批 =", (await listPendingPermits(fakePaseo2)).length);

  setGoal("smoke-agent-1", { objective: "冒烟目标：跑通轮次预算", maxTurns: 2, provider: "qodercn" });
  const agent = { id: "smoke-agent-1", workspaceId: null, parentAgentId: null, provider: "qodercn", cwd: "", title: "冒烟会话" };
  recordTurn(agent, "completed");
  await new Promise((r) => setTimeout(r, 1100));
  recordTurn(agent, "completed");
  const goals = listGoals();
  const g = goals.find((x) => x.agentId === "smoke-agent-1");
  console.log("6) 目标记账 =", g && { turnsUsed: g.turnsUsed, maxTurns: g.maxTurns, timeUsedSeconds: g.timeUsedSeconds, overLimit: g.overLimit, status: g.status });

  const cap = await inspectCapabilities(fakePaseo, "smoke-agent-1");
  console.log("7) 台账 =", { plugins: cap.plugins.length, providers: cap.providers.length, skills: cap.skills.length, drift: cap.drift.length, agentCmds: cap.agentSkills?.commands.map((c) => c.name) });
  console.log("8) 漂移前 3 =", cap.drift.slice(0, 8).map((d) => `${d.level}: ${d.text.slice(0, 90)}`));
  console.log("9b) firefox 通道 =", cap.providers.flatMap(x=>x.mcpServers.filter(m=>/firefox/i.test(m.name)).map(m=>`${x.id}:${m.via}`)).join(" "));
  console.log("9) 插件扩展点 =", cap.plugins.map((p) => `${p.id}:${p.extensionPoints.slice(0,9).join("/")+" ("+String(p.extensionPoints.length)+")"}`).join(" "));

  recordSkillUse("opencode", "explainer", "test:smoke");
  const usage = JSON.parse(readFileSync(join(homedir(), ".paseo", "workflow", "skill-usage.json"), "utf8"));
  console.log("10) skill-usage.json =", JSON.stringify(usage).slice(0, 200));
  disposeQuestions();
  console.log("11) 卸载后待答 =", listQuestions().length, "| 用时", Date.now() - askedAt, "ms");
}

/**
 * parity 自检会往真实 goals.json / skill-usage.json 写测试记录（setGoal / recordSkillUse），
 * 这里开跑前备份原文、结束（含异常）按原文还原，避免污染真实状态。
 */
async function main() {
  const wfRoot = join(homedir(), ".paseo", "workflow");
  const goalsPath = join(wfRoot, "goals.json");
  const skillPath = join(wfRoot, "skill-usage.json");
  const beforeGoals = existsSync(goalsPath) ? readFileSync(goalsPath, "utf8") : null;
  const beforeSkill = existsSync(skillPath) ? readFileSync(skillPath, "utf8") : null;
  try {
    await runChecks();
  } finally {
    if (beforeGoals === null) rmSync(goalsPath, { force: true });
    else writeFileSync(goalsPath, beforeGoals, "utf8");
    if (beforeSkill === null) rmSync(skillPath, { force: true });
    else writeFileSync(skillPath, beforeSkill, "utf8");
    console.log("已还原 goals.json / skill-usage.json（自检不留下测试目标或技能计数）");
  }
}

void main();
