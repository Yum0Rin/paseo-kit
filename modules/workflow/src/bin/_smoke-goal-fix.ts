/**
 * 目标弹层/无人值守/实时计时 三条修复的针对性自检。
 * 跑法：npx tsx bin/_smoke-goal-fix.ts
 * 会往真 goals.json 写 smoke-goal-fix-1；结束按开跑前的备份还原（并剔除历史遗留的 smoke-* 记录），还原后读回确认。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getGoal, listGoals, markTurnStart, recordTurn, setGoal, nextAutoDrive, buildGoalTools, noteTurnStart, noteTurnFinish, turnStartOf } from "../server/goals";
import { modesFromHandle, pickAutonomousMode } from "../server/agent-mode";
import { workflowRoot } from "../server/store";

const goalsPath = join(workflowRoot, "goals.json");

const id = "smoke-goal-fix-1";
const checks: Array<[string, boolean, string]> = [];
function check(name: string, ok: boolean, detail = "") {
  checks.push([name, ok, detail]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  → ${detail}` : ""}`);
}

async function main() {
  // ---- 1. 无人值守传参错位：旧形状 vs 新形状 ----
  const snapshot = {
    status: "idle",
    currentModeId: "default",
    availableModes: [
      { id: "default", label: "Default" },
      { id: "plan", label: "Plan" },
      { id: "auto", label: "Auto" },
      { id: "yolo", label: "YOLO" },
    ],
  };
  const oldShape = modesFromHandle(snapshot.availableModes);
  check("旧传参（已剥壳的数组）读不到模式 —— 这就是 bug 本身", oldShape.modes.length === 0 && oldShape.currentId === null,
    `modes=${oldShape.modes.length} currentId=${oldShape.currentId}`);
  const newShape = modesFromHandle(snapshot);
  const chosen = pickAutonomousMode(newShape.modes);
  check("新传参（handle.current() 快照）读到全部模式", newShape.modes.length === 4, newShape.modes.map(m => m.id).join(","));
  check("按优先级挑中 yolo", chosen?.id === "yolo", String(chosen?.id));
  check("priorModeId 读得到（恢复模式的前提）", newShape.currentId === "default", String(newShape.currentId));

  // ---- 2. 实时计时 ----
  setGoal(id, { objective: "自检：实时计时", status: "active", autoDrive: true, autoMode: true, reset: true });
  check("登记后无进行中轮次", listGoals().find(g => g.agentId === id)?.runningSince === null);
  markTurnStart(id);
  const mid = listGoals().find(g => g.agentId === id);
  check("turn.before 打上 runningSince", typeof mid?.runningSince === "number", String(mid?.runningSince));
  const liveSeconds = (mid?.timeUsedSeconds ?? 0) + ((Date.now() - (mid?.runningSince ?? Date.now())) / 1000);
  await new Promise(r => setTimeout(r, 1200));
  const running = listGoals().find(g => g.agentId === id);
  const liveRunning = (running?.timeUsedSeconds ?? 0) + ((Date.now() - (running?.runningSince ?? Date.now())) / 1000);
  check("轮次未结束时 ⏱ 已在走（不是冻在 0）", liveRunning >= 1 && liveRunning < 10, `${liveRunning.toFixed(2)}s 起点 ${liveSeconds.toFixed(2)}s`);
  recordTurn({ id, provider: "qodercn" } as never, "completed");
  const after = listGoals().find(g => g.agentId === id);
  check("recordTurn 只累加本轮实际时长（不含排队空闲）",
    (after?.timeUsedSeconds ?? 0) >= 1 && (after?.timeUsedSeconds ?? 0) < 10 && after?.turnsUsed === 1,
    `turns=${after?.turnsUsed} time=${after?.timeUsedSeconds}s`);
  check("轮末清掉 runningSince", after?.runningSince === null, String(after?.runningSince));

  // ---- 3. 空闲点发布要当场催一轮 ----
  const text = nextAutoDrive(id, "completed", "publish");
  check("publish 触发能拿到继续文本（不再只有 turn.after 才驱动）", Boolean(text?.includes("继续推进目标")));
  const turnEndFailed = nextAutoDrive(id, "failed", "turn_end");
  check("turn_end 且本轮失败 → 不驱动", turnEndFailed === null);

  setGoal(id, { status: "paused" });
  check("目标暂停 → publish 也不驱动", nextAutoDrive(id, "completed", "publish") === null);

  setGoal(id, { status: "active", maxTurns: 1 });
  check("已到预算上限 → publish 也不驱动", nextAutoDrive(id, "completed", "publish") === null);

  setGoal(id, { maxTurns: null });
  check("publish 不受 outcome 影响（空闲催轮跟本轮成败无关）", Boolean(nextAutoDrive(id, "failed", "publish")));

  // ---- 4. 脏 activeSince 不把计时挂死 ----
  const live = getGoal(id)!;
  live.activeSince = Date.now() - 8_000_000;
  setGoal(id, {});
  check("activeSince 超过 2h 视为脏标记，不再报进行中", listGoals().find(g => g.agentId === id)?.runningSince === null);

  // ---- 5. agent 在自己的轮次里调 wf_goal 设目标：此刻就该开始计时 ----
  const [goalTool] = buildGoalTools();
  const exec = (goalTool as unknown as { execute?: (i: unknown, c: unknown) => Promise<{ text?: string }> | { text?: string } }).execute;
  if (typeof exec !== "function") {
    check("wf_goal 工具拿得到 execute", false, "SDK 形状变了，本条没测到");
  } else {
    const toolId = "smoke-goal-fix-2";
    const out = await exec({ action: "set", objective: "自检：工具路径计时", autoDrive: false, autoMode: false }, { agent: { id: toolId, provider: "qodercn" } });
    const view = listGoals().find(g => g.agentId === toolId);
    check("轮次中调 wf_goal 设目标，runningSince 立刻有值（不再等 turn.before）",
      typeof view?.runningSince === "number", `${view?.runningSince} · ${out?.text ?? ""}`);
  }

  // ---- 6. 轮跑到一半才设目标：起点要回捞真实轮起点，而不是设目标此刻 ----
  const lateId = "smoke-goal-fix-3";
  noteTurnStart(lateId, Date.now() - 30 * 60 * 1000);
  setGoal(lateId, { objective: "自检：轮中途设目标", status: "active", reset: true });
  markTurnStart(lateId, turnStartOf(lateId) ?? undefined);
  const late = listGoals().find(g => g.agentId === lateId);
  const back = late?.runningSince ? (Date.now() - late.runningSince) / 1000 : -1;
  check("轮中途设目标按真实起点回捞（约 30 分钟前）", back > 1790 && back < 1810, `${(back / 60).toFixed(1)} 分钟`);

  // ---- 7. 钩子丢事件留下的过旧起点不可信，回落到设目标此刻 ----
  const staleId = "smoke-goal-fix-4";
  noteTurnStart(staleId, Date.now() - 3 * 3_600_000);
  setGoal(staleId, { objective: "自检：脏起点", status: "active", reset: true });
  markTurnStart(staleId, turnStartOf(staleId) ?? undefined);
  const stale = listGoals().find(g => g.agentId === staleId);
  const staleBack = stale?.runningSince ? (Date.now() - stale.runningSince) / 1000 : -1;
  check("起点早于 2h 视为不可信，回落到设目标此刻", staleBack >= 0 && staleBack < 5, `${staleBack.toFixed(1)}s`);
  noteTurnFinish(staleId);
  check("轮结束后清掉轮起点记录", turnStartOf(staleId) === null);
}

/** 备份里剔掉本脚本这类 smoke-* 记录再落盘：既还原真实数据，也顺手清掉历史遗留 */
function restore(backup: string | null) {
  if (backup === null) { console.log("goals.json 开跑前不存在，跳过还原"); return; }
  const parsed = JSON.parse(backup) as { goals?: Record<string, unknown> };
  const goals = Object.fromEntries(Object.entries(parsed.goals ?? {}).filter(([key]) => !key.startsWith("smoke-")));
  writeFileSync(goalsPath, `${JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), goals }, null, 2)}\n`, "utf8");
}

async function run() {
  const backup = existsSync(goalsPath) ? readFileSync(goalsPath, "utf8") : null;
  try {
    await main();
  } finally {
    restore(backup);
    // 插件进程有 5s goals 缓存，等它过期再读回，确认没被回填
    await new Promise(r => setTimeout(r, 5_600));
    const after = JSON.parse(readFileSync(goalsPath, "utf8")) as { goals?: Record<string, unknown> };
    const keys = Object.keys(after.goals ?? {});
    console.log(`还原读回：smoke 记录 ${after.goals?.[id] ? "仍在（被插件回填）" : "已清除"} · 现存 ${keys.length} 条 [${keys.join(", ")}]`);
  }
}

void run().then(() => {
  const failed = checks.filter(([, ok]) => !ok);
  console.log(`\n_smoke-goal-fix ${failed.length ? `FAIL ${failed.length}/${checks.length}` : `ALL ${checks.length}/${checks.length} PASS`}`);
  process.exit(failed.length ? 1 : 0);
});
