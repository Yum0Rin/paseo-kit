/**
 * watchdog 自检：纯判定 + 状态机 + job 对账。全部用临时目录，不碰真实 ~/.paseo。
 * 跑法：node bin/_smoke-watchdog.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WATCHDOG_DEFAULTS,
  buildAgentEventTimes,
  decideAgentStale,
  readWatchdogState,
  runWatchdogScan,
} from "../server/watchdog.mjs";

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
const baseCfg = {
  ...WATCHDOG_DEFAULTS,
  enabled: true,
  dryRun: true,
  allowReload: false,
  reconcileJobs: false,
  confirmScans: 2,
};

function meta(patch = {}) {
  return {
    id: "a-1",
    file: "a-1.json",
    provider: "codebuddy-code",
    cwd: "C:\\tmp",
    workspaceId: "wks_1",
    title: "测试会话",
    lastStatus: "running",
    requiresAttention: false,
    attentionReason: null,
    internal: false,
    archivedAt: null,
    updatedAt: new Date(NOW - 20 * MIN).toISOString(),
    lastActivityAt: new Date(NOW - 20 * MIN).toISOString(),
    lastUserMessageAt: new Date(NOW - 30 * MIN).toISOString(),
    ...patch,
  };
}
const decideInput = {
  now: NOW,
  staleMs: 10 * MIN,
  legacyMaxAgeMs: 24 * 60 * MIN,
  skipInternal: true,
  mtimeMs: NOW - 20 * MIN,
  lastEventMs: null,
};

// 1) 纯判定
{
  const d = decideAgentStale(meta(), decideInput);
  check("running + 全部证据过期 → 判失联", d.stale === true, d.reason);
}
{
  const d = decideAgentStale(meta(), { ...decideInput, mtimeMs: NOW - 1 * MIN });
  check("文件刚被写过 → 判活", d.stale === false, d.reason);
}
{
  const d = decideAgentStale(meta(), { ...decideInput, lastEventMs: NOW - 2 * MIN });
  check("最近有事件 → 判活", d.stale === false, d.reason);
}
{
  const d = decideAgentStale(meta({ requiresAttention: true, attentionReason: "permission" }), decideInput);
  check("等待用户处理 → 不判失联", d.stale === false, d.reason);
}
{
  const d = decideAgentStale(meta({ lastStatus: "idle" }), decideInput);
  check("非 running → 不判失联", d.stale === false, d.reason);
}
{
  const d = decideAgentStale(meta({ archivedAt: new Date(NOW - MIN).toISOString() }), decideInput);
  check("已归档 → 不判失联", d.stale === false, d.reason);
}
{
  const d = decideAgentStale(meta({ internal: true }), decideInput);
  check("内部会话 → 跳过", d.stale === false, d.reason);
}
{
  const old = NOW - 48 * 60 * MIN;
  const d = decideAgentStale(
    meta({ updatedAt: new Date(old).toISOString(), lastActivityAt: new Date(old).toISOString() }),
    { ...decideInput, mtimeMs: old },
  );
  check("超过 24h → 标 legacy 不判死", d.stale === false && d.legacy === true, d.reason);
}
{
  const d = decideAgentStale(meta({ updatedAt: null, lastActivityAt: null }), { ...decideInput, mtimeMs: null });
  check("无任何时间证据 → 不判死", d.stale === false, d.reason);
}
{
  const d = decideAgentStale(null, decideInput);
  check("元数据解析失败 → 不判死", d.stale === false, d.reason);
}

// 2) 事件侧证据提取
{
  const map = buildAgentEventTimes([
    { ts: "2026-12-10T00:00:00.000Z", actor: "agent:a-1", type: "turn.finished", data: {} },
    { ts: "2026-12-10T00:02:00.000Z", actor: "plugin:watchdog", type: "watchdog.stale", data: { agentId: "a-1" } },
    { ts: "2026-12-10T00:01:00.000Z", actor: "daemon", type: "agent.created", data: { agentId: "a-1" } },
    { ts: "2026-12-10T00:03:00.000Z", actor: "plugin:x", type: "relay.started", data: { agentId: "a-2" } },
  ]);
  check("watchdog 事件不算生命证据", map.get("a-1") === Date.parse("2026-12-10T00:01:00.000Z"), String(map.get("a-1")));
  check("actor=agent:xxx 也能提取", map.has("a-1") && map.get("a-2") === Date.parse("2026-12-10T00:03:00.000Z"));
}

// 3) 状态机：两轮确认 → 只发一次 → 恢复
{
  const root = mkdtempSync(join(tmpdir(), "wf-watchdog-"));
  try {
    const agentsRoot = join(root, "agents", "C-Users-test");
    mkdirSync(agentsRoot, { recursive: true });
    const file = join(agentsRoot, "a-stale.json");
    const staleMeta = {
      id: "a-stale",
      provider: "codebuddy-code",
      cwd: "C:\\tmp",
      workspaceId: "wks_1",
      title: "卡死会话",
      lastStatus: "running",
      createdAt: new Date(NOW - 60 * MIN).toISOString(),
      updatedAt: new Date(NOW - 20 * MIN).toISOString(),
      lastActivityAt: new Date(NOW - 20 * MIN).toISOString(),
      lastUserMessageAt: new Date(NOW - 30 * MIN).toISOString(),
      requiresAttention: false,
      internal: false,
    };
    writeFileSync(file, JSON.stringify(staleMeta), "utf8");
    const old = new Date(NOW - 20 * MIN);
    utimesSync(file, old, old);

    const scan1 = await runWatchdogScan({ root, agentsRoot, now: NOW, cfg: baseCfg });
    check("第 1 次扫描只记 scans，不发 stale", scan1.stats.stale === 1 && !scan1.events.some((e) => e.type === "watchdog.stale"), JSON.stringify(scan1.events));

    const scan2 = await runWatchdogScan({ root, agentsRoot, now: NOW + 1 * MIN, cfg: baseCfg });
    check("第 2 次扫描确认后发 watchdog.stale", scan2.events.filter((e) => e.type === "watchdog.stale").length === 1, scan2.events.map((e) => e.type).join(","));
    const state2 = readWatchdogState(root);
    check("状态文件记下 emittedAt/scans", Boolean(state2.agents["a-stale"]?.emittedAt) && state2.agents["a-stale"].scans === 2);

    const scan3 = await runWatchdogScan({ root, agentsRoot, now: NOW + 2 * MIN, cfg: baseCfg });
    check("冷却期内不重复刷 stale", !scan3.events.some((e) => e.type === "watchdog.stale"));

    // 会话恢复：json 更新 + mtime 变新
    writeFileSync(file, JSON.stringify({ ...staleMeta, updatedAt: new Date(NOW + 3 * MIN).toISOString(), lastActivityAt: new Date(NOW + 3 * MIN).toISOString() }), "utf8");
    const fresh = new Date(NOW + 3 * MIN);
    utimesSync(file, fresh, fresh);
    const scan4 = await runWatchdogScan({ root, agentsRoot, now: NOW + 3 * MIN, cfg: baseCfg });
    check("恢复后发 watchdog.recovered 并清状态", scan4.events.some((e) => e.type === "watchdog.recovered") && Object.keys(readWatchdogState(root).agents).length === 0, scan4.events.map((e) => e.type).join(","));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 4) job 租约对账（心跳超时 + 进程不存在 → job.stale）
{
  const root = mkdtempSync(join(tmpdir(), "wf-watchdog-job-"));
  try {
    mkdirSync(join(root, "jobs"), { recursive: true });
    const agentDir = join(root, "agents");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(root, "jobs", "j-dead.json"),
      JSON.stringify({
        id: "j-dead",
        title: "死掉的 job",
        command: "node -e 1",
        cwd: "C:\\tmp",
        logPath: join(root, "j.log"),
        status: "running",
        startedAt: new Date(NOW - 30 * MIN).toISOString(),
        supervisorStartedAt: new Date(NOW - 30 * MIN).toISOString(),
        heartbeatAt: new Date(NOW - 10 * MIN).toISOString(),
        supervisorPid: 2147483646,
        childPid: 2147483646,
      }),
      "utf8",
    );
    const result = await runWatchdogScan({ root, agentsRoot: agentDir, now: NOW, cfg: { ...baseCfg, reconcileJobs: true } });
    const jobEvents = result.events.filter((e) => e.type === "job.stale" || e.type === "job.orphaned");
    check("心跳超时 job 被判 stale", jobEvents.length === 1 && jobEvents[0].type === "job.stale", jobEvents.map((e) => e.type).join(",") || "无事件");
    const job = JSON.parse((await import("node:fs")).readFileSync(join(root, "jobs", "j-dead.json"), "utf8"));
    check("job 状态回写为 stale", job.status === "stale");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
