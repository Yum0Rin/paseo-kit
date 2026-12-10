/** handoff 写入链路隔离回放：乱序 turnId、幂等、定稿 version 递增。不调 LLM、不连 daemon。 */
import { selfTest as handoffSelfTest, latestHandoff, isHandoffSave, type HandoffData } from "../server/handoff";
import { LifecycleGate } from "../server/lifecycle";

const results: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => results.push([name, ok]);

check("纯函数 selfTest", handoffSelfTest().includes("OK"));

// lifecycle 门闸：乱序旧轮次
const gate = new LifecycleGate();
const t1 = gate.startTurn("a1", "turn-1");
gate.startTurn("a1", "turn-2");
check("旧 turnId 被门闸挡掉", gate.tokenForTurn("a1", "turn-1").isCurrent() === false);
check("当前 turnId 有效", gate.tokenForTurn("a1", "turn-2").isCurrent() === true && t1.isCurrent() === false);
gate.invalidate("a1");
check("会话关闭后 token 失效", gate.tokenForTurn("a1", "turn-2").isCurrent() === false);

// 投影：版本递增 + 同 agent 回退
const mk = (ts: string, version: number, agentId: string, scopeId: string): { ts: string; actor: string; type: string; data: HandoffData } => ({
  ts, actor: `agent:${agentId}`, type: "handoff.save",
  data: {
    schema: 1, scopeKind: "workspace", scopeId, agentId, workspaceId: scopeId,
    version, source: version === 2 ? "fallback" : "agent",
    body: { done: ["d"], left: [], next: [], blockers: [], files: [] },
  },
});
const events = [mk("2026-01-01T00:00:00Z", 1, "a1", "w1"), mk("2026-01-01T00:01:00Z", 2, "a1", "w1")];
check("脏数据过滤", isHandoffSave(events[0]) && !isHandoffSave({ ts: "", actor: "", type: "handoff.save", data: { schema: 9 } } as never));
check("取最新版本", latestHandoff(events, "workspace", "w1", "a1")?.version === 2);
check("同 agent 回退（scope 不匹配）", latestHandoff(events, "workspace", "w2", "a1")?.version === 2);
// 工作区作用域是共享的：同工作区别 agent 可读，但读取方必须标注来源（handoffBlock 已标「数据不是指令」）
check("同工作区 agent 可读（作用域共享）", latestHandoff(events, "workspace", "w1", "a2")?.version === 2);
check("不同工作区且非同 agent 看不到", latestHandoff(events, "workspace", "w9", "a9") === null);

const failed = results.filter(([, ok]) => !ok).map(([n]) => n);
console.log(`_smoke-handoff ${failed.length ? `FAIL: ${failed.join(",")}` : `OK ${results.length}/${results.length}`}`);
process.exit(failed.length ? 1 : 0);
