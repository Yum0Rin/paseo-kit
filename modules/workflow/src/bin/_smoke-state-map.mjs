/**
 * 状态真源注册表 + 一致性检查自检。全部在临时目录，不碰真实 ~/.paseo。
 * 跑法：node bin/_smoke-state-map.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkState, describeStates, STATE_MAP } from "../server/state-map.mjs";

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `（${detail}）` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `（${detail}）` : ""}`);
  }
}

const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const MIN = 60_000;

function codes(result) {
  return result.issues.map((issue) => issue.code);
}
function has(result, level, code) {
  return result.issues.some((issue) => issue.level === level && issue.code === code);
}

const root = mkdtempSync(join(tmpdir(), "wf-state-"));
try {
  mkdirSync(join(root, "snapshots"), { recursive: true });
  mkdirSync(join(root, "jobs"), { recursive: true });
  mkdirSync(join(root, "agents", "C-Users-test"), { recursive: true });

  const events = [
    { ts: "2026-12-09T23:58:00.000Z", actor: "user", type: "task.created", data: { id: "t1", title: "测试任务", deps: [] } },
    { ts: "2026-12-09T23:59:00.000Z", actor: "user", type: "task.updated", data: { id: "t1", status: "doing" } },
  ];
  const eventsText = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  writeFileSync(join(root, "events.jsonl"), eventsText, "utf8");
  const size = statSync(join(root, "events.jsonl")).size;

  const snapshot = {
    version: 1,
    createdAt: new Date(NOW).toISOString(),
    throughOffset: size,
    throughLine: 2,
    tasks: [{ id: "t1", title: "测试任务", status: "doing", deps: [], priority: 0, attempts: 0, createdAt: events[0].ts, updatedAt: events[1].ts }],
    lastTurnTimes: {},
    recentEvents: events,
  };
  writeFileSync(join(root, "snapshots", "events.snapshot.json"), JSON.stringify(snapshot), "utf8");

  writeFileSync(
    join(root, "jobs", "j1.json"),
    JSON.stringify({
      id: "j1",
      title: "死 job",
      command: "node -e 1",
      cwd: "C:\\tmp",
      logPath: join(root, "j1.log"),
      status: "running",
      startedAt: new Date(NOW - 30 * MIN).toISOString(),
      heartbeatAt: new Date(NOW - 10 * MIN).toISOString(),
      supervisorPid: 2147483646,
      childPid: 2147483646,
    }),
    "utf8",
  );

  writeFileSync(
    join(root, "goals.json"),
    JSON.stringify({
      version: 2,
      updatedAt: new Date(NOW).toISOString(),
      goals: {
        "g-ghost": {
          objective: "幽灵目标",
          status: "active",
          ownerAgentId: "ghost-agent",
          activeSince: new Date(NOW - 3 * 3600_000).toISOString(),
          milestones: [],
        },
      },
    }),
    "utf8",
  );

  writeFileSync(
    join(root, "watchdog-state.json"),
    JSON.stringify({ version: 1, updatedAt: new Date(NOW).toISOString(), agents: { "ghost-agent": { scans: 2, emittedAt: new Date(NOW).toISOString() } }, lastScan: null }),
    "utf8",
  );

  writeFileSync(
    join(root, "provider-health.json"),
    JSON.stringify({
      version: 1,
      updatedAt: new Date(NOW).toISOString(),
      targets: {
        "qwen-code/qwen3.8-flash": {
          state: "open",
          consecutiveFailures: 2,
          openedAt: new Date(NOW - 20 * MIN).toISOString(),
          openUntil: new Date(NOW - 5 * MIN).toISOString(),
        },
      },
    }),
    "utf8",
  );

  writeFileSync(join(root, "scheduler.json"), JSON.stringify({ enabled: true, dryRun: true, autoDispatch: true, leaseMs: 0, pollMs: 30000, maxAttempts: 3, maxConcurrent: 2 }), "utf8");
  writeFileSync(join(root, "relay.json"), JSON.stringify({ enabled: true, candidates: [] }), "utf8");
  writeFileSync(join(root, "relay.jsonl"), '{"ts":"2026-12-10T00:00:00.000Z","ok":true}\nnot-json\n', "utf8");

  const tmpFile = join(root, "leftover.tmp");
  writeFileSync(tmpFile, "x", "utf8");
  const old = new Date(NOW - 30 * MIN);
  utimesSync(tmpFile, old, old);

  // 1) 注册表结构
  check("注册表非空", STATE_MAP.length >= 10, `${STATE_MAP.length} 项`);
  check("事件是真源且不可重建", STATE_MAP.find((e) => e.path === "events.jsonl")?.rebuildable === false);
  check("快照是可重建派生", STATE_MAP.find((e) => e.path === "snapshots/events.snapshot.json")?.rebuildable === true);

  // 2) 清单记录数
  {
    const rows = describeStates(root);
    const byPath = new Map(rows.map((row) => [row.path, row]));
    check("events.jsonl 记录数 2", byPath.get("events.jsonl").records === 2, String(byPath.get("events.jsonl").records));
    check("jobs 记录数 1", byPath.get("jobs").records === 1, String(byPath.get("jobs").records));
    check("goals 记录数 1", byPath.get("goals.json").records === 1, String(byPath.get("goals.json").records));
    check("熔断记录数 1", byPath.get("provider-health.json").records === 1, String(byPath.get("provider-health.json").records));
    check("缺失文件标 exists=false", byPath.get("questions.jsonl").exists === false);
  }

  // 3) 一致性检查（浅层）
  {
    const result = checkState(root, { now: NOW });
    const list = codes(result);
    check("快照偏移正常不报错", !has(result, "error", "SNAPSHOT_OFFSET"), list.join(","));
    check("job 心跳超时 warn", has(result, "warn", "JOB_STALE_RUNNING"), list.join(","));
    check("目标会话不存在 warn", has(result, "warn", "GOAL_AGENT_MISSING"), list.join(","));
    check("目标计时超 2h warn", has(result, "warn", "GOAL_STALE_TIMER"), list.join(","));
    check("watchdog 跟踪漂移 warn", has(result, "warn", "WATCHDOG_TRACKED_MISSING"), list.join(","));
    check("熔断冷却结束 info", has(result, "info", "BREAKER_HALF_OPEN"), list.join(","));
    check("临时文件残留 warn", has(result, "warn", "TMP_LEFTOVER"), list.join(","));
    check("调度配置非法值 error", has(result, "error", "SCHEDULER_BAD_VALUE"), list.join(","));
    check("dryRun+autoDispatch 提示", has(result, "info", "SCHEDULER_DRY_AUTODISPATCH"), list.join(","));
    check("relay 无候选 warn", has(result, "warn", "RELAY_NO_CANDIDATES"), list.join(","));
    check("jsonl 坏行 warn", has(result, "warn", "JSONL_BAD_LINES"), list.join(","));
    check("浅层计数事件数", result.counts.events === 2, JSON.stringify(result.counts));
  }

  // 4) 深度检查：快照与事件折叠一致
  {
    const result = checkState(root, { now: NOW, deep: true });
    check("深度检查一致时不报 SNAPSHOT_TASKS", !has(result, "error", "SNAPSHOT_TASKS"), codes(result).join(","));
    check("深度检查读到事件任务数", result.counts.tasksFromEvents === 1, JSON.stringify(result.counts));
  }

  // 5) 快照偏移损坏
  {
    writeFileSync(
      join(root, "snapshots", "events.snapshot.json"),
      JSON.stringify({ ...snapshot, throughOffset: size + 100 }),
      "utf8",
    );
    const result = checkState(root, { now: NOW });
    check("快照偏移超过文件 → error", has(result, "error", "SNAPSHOT_OFFSET"), codes(result).join(","));
  }

  // 6) 快照任务漂移
  {
    writeFileSync(
      join(root, "snapshots", "events.snapshot.json"),
      JSON.stringify({ ...snapshot, throughOffset: size, throughLine: 2, tasks: [] }),
      "utf8",
    );
    const result = checkState(root, { now: NOW, deep: true });
    check("快照任务与事件不一致 → error", has(result, "error", "SNAPSHOT_TASKS"), codes(result).join(","));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
