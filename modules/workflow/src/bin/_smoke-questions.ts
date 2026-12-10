import { ask, answerQuestion, listQuestions, disposeQuestions } from "../server/questions";

let passed = 0;
function check(name: string, ok: unknown) {
  if (ok !== true) throw new Error(`FAIL ${name}`);
  passed++;
  console.log(`PASS ${name}`);
}

async function main() {
  const appended: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const paseo = {
    agents: {
      ref: () => ({ timeline: { append: async (item: { kind: string; data: Record<string, unknown> }) => { appended.push(item); } } }),
    },
  };
  const waiting = ask({
    question: "选择要保留的功能",
    header: "功能",
    options: [{ label: "监控" }, { label: "导出" }, { label: "终端" }],
    multiSelect: true,
    agentId: "question-smoke",
    provider: "test",
    paseo,
  });
  const id = listQuestions()[0]?.id ?? "";
  const first = answerQuestion(id, { label: "监控", append: true });
  check("点选立即返回已选集合", first.ok && first.picked.length === 1 && first.picked[0] === "监控");
  check("列表真源显示已选", JSON.stringify(listQuestions()[0]?.picked) === JSON.stringify(["监控"]));
  const duplicate = answerQuestion(id, { label: "监控", append: true });
  check("重复点选不重复计数", duplicate.ok && duplicate.picked.length === 1);
  answerQuestion(id, { label: "导出", append: true });
  const emptySubmit = answerQuestion(id, { text: "" });
  const result = await waiting;
  check("空提交只发送已选项，不附加占位文本", emptySubmit.ok && result.kind === "answered" && result.answer === "监控；导出");
  await new Promise(resolve => setImmediate(resolve));
  check("内联提问与回答卡使用合法 kind", appended.length === 2 && appended.every(item => /^[a-z][a-z0-9-]*$/.test(item.kind)) && appended[0]?.kind === "wf-question" && appended[1]?.kind === "wf-question-answered");

  const noSelection = ask({ question: "至少选一项", options: [{ label: "A" }, { label: "B" }], multiSelect: true, agentId: "question-empty", provider: "test" });
  const emptyId = listQuestions()[0]?.id ?? "";
  const rejected = answerQuestion(emptyId, { text: "" });
  check("没有已选项时拒绝空提交", !rejected.ok && listQuestions()[0]?.id === emptyId);
  answerQuestion(emptyId, { text: "自定义答案" });
  check("多选可携带自由文本", (await noSelection).answer === "自定义答案");

  const dismissed = ask({ question: "忽略测试", agentId: "question-dismiss", provider: "test" });
  const dismissedId = listQuestions()[0]?.id ?? "";
  answerQuestion(dismissedId, { dismiss: true });
  check("忽略不伪装成用户答案", (await dismissed).kind === "dismissed");
  disposeQuestions();
  console.log(`\n${passed}/${passed} passed`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
