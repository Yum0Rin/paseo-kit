import { LifecycleGate } from "../server/lifecycle";
import { registerHooks } from "../server/hooks";
import { handleTurnAfter } from "../server/relay";

let passed = 0;
function check(name: string, ok: unknown) {
  if (ok !== true) throw new Error(`FAIL ${name}`);
  passed++;
  console.log(`PASS ${name}`);
}

async function main() {
  const gate = new LifecycleGate();
  const first = gate.startTurn("a", "t1");
  check("当前轮次有效", first.isCurrent());
  const second = gate.startTurn("a", "t2");
  check("新一轮使旧轮次失效", second.isCurrent() && !first.isCurrent());
  check("乱序旧轮次不会重新生效", !gate.tokenForTurn("a", "t1").isCurrent());
  check("重复 after 不新建代际", gate.tokenForTurn("a", "t2").isCurrent());
  const noId = gate.startTurn("a", null);
  check("缺省 turnId 的新轮次仍推进代际", noId.isCurrent() && !second.isCurrent());
  gate.invalidate("a");
  check("关闭会话使待办任务失效", !noId.isCurrent() && !gate.tokenForTurn("a", null).isCurrent());
  const resumed = gate.startTurn("a", "t3");
  check("关闭后的新一轮可正常开始", resumed.isCurrent());
  const other = gate.startTurn("b", "t1");
  gate.invalidateAll();
  check("插件卸载使全部代际失效", !resumed.isCurrent() && !other.isCurrent());

  type Hook = (payload: any, context?: any) => Promise<any>;
  const hooks = new Map<string, Hook>();
  const cleanup = registerHooks({
    addHook: (name: string, hook: Hook) => { hooks.set(name, hook); },
  } as never);
  try {
    const base = {
      agentId: "history-agent",
      workspaceId: "w",
      provider: "codebuddy-code/model",
      cwd: "C:\\work",
      reason: "import",
      title: "导入会话",
      labels: {},
      tools: [] as unknown[],
      env: {},
      mcpServers: {},
    };
    const history = await hooks.get("agent.open.before")!({ request: { ...base, purpose: "history" } });
    check("history/import 不注入交互工具", history.tools.length === 0);
    const interactive = await hooks.get("agent.open.before")!({ request: { ...base, reason: "resume", purpose: "interactive" } });
    check("interactive 会话注入任务提问目标工具", interactive.tools.length > 0);
    const before = hooks.get("agent.turn.before")!;
    await before({ agent: { id: "relay-stale" }, turnId: "old" });
    await before({ agent: { id: "relay-stale" }, turnId: "new" });
    let creates = 0;
    const paseo = {
      agents: {
        ref: () => ({ timeline: { refetch: async () => ({ items: [{ type: "user_message", text: "测试旧轮次" }] }) } }),
        create: async () => { creates++; return { id: "should-not-exist" }; },
      },
    };
    await handleTurnAfter({
      agent: { id: "relay-stale", workspaceId: null, provider: "codebuddy-code/model", cwd: "C:\\work", title: "旧轮次" },
      outcome: { kind: "failed", error: { message: "429 quota" } },
      paseo,
      isCurrent: () => false,
    });
    check("失效接力在读取上下文前退出且不创建会话", creates === 0);
    let current = true;
    let staleCreates = 0;
    await handleTurnAfter({
      agent: { id: "relay-becomes-stale", workspaceId: null, provider: "codebuddy-code/model", cwd: "C:\\work", title: "读取中失效" },
      outcome: { kind: "failed", error: { message: "429 quota" } },
      paseo: {
        agents: {
          ref: () => ({ timeline: { refetch: async () => { current = false; return { items: [{ type: "user_message", text: "旧上下文" }] }; } } }),
          create: async () => { staleCreates++; return { id: "should-not-exist" }; },
        },
      },
      isCurrent: () => current,
    });
    check("读取上下文期间失效也不创建接力", staleCreates === 0);
  } finally {
    cleanup();
  }
  console.log(`\n${passed}/${passed} passed`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
