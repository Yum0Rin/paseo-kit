#!/usr/bin/env node
/**
 * R1 自检：事件快照 + job 租约。
 * 全部在临时目录跑，不读写真实 ~/.paseo/workflow 的任务状态。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEventLine,
  archiveEvents,
  buildSnapshot,
  loadEventState,
  projectTasksFromEvents,
  readAllEvents,
  resetEventCache,
} from "../server/event-store.mjs";
import { listJobs, readJob, reconcileJobs, writeJob } from "../server/job-store.mjs";

let pass = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

const root = mkdtempSync(join(tmpdir(), "paseo-wf-r1-"));
const deadPid = 99999999;

try {
  // 400 个任务 × 3 条事件 + 若干 turn.finished = 1200+ 条
  const base = Date.parse("2026-12-10T00:00:00.000Z");
  let seq = 0;
  for (let i = 0; i < 400; i += 1) {
    const id = `t-${i}`;
    const ts = new Date(base + i * 1000).toISOString();
    appendEventLine(root, { ts, actor: "smoke", type: "task.created", data: { id, title: `任务 ${i}`, deps: [] } });
    appendEventLine(root, { ts: new Date(base + i * 1000 + 1).toISOString(), actor: "smoke", type: "task.claimed", data: { id, owner: "smoke" } });
    appendEventLine(root, { ts: new Date(base + i * 1000 + 2).toISOString(), actor: "smoke", type: "task.done", data: { id, receipt: "ok", evidence: "typecheck 0" } });
    if (i % 10 === 0) {
      seq += 1;
      appendEventLine(root, {
        ts: new Date(base + i * 1000 + 3).toISOString(),
        actor: "smoke",
        type: "turn.finished",
        data: { agentId: `a-${i % 7}`, outcome: "completed" },
      });
    }
  }

  ok("全量折叠与快照折叠一致", () => {
    resetEventCache();
    const state = loadEventState(root);
    const all = readAllEvents(root);
    const expected = projectTasksFromEvents(all);
    assert.equal(state.tasks.length, 400);
    assert.deepEqual(state.tasks, expected);
    assert.equal(state.events.length, all.length);
    assert.equal(Object.keys(state.lastTurnTimes).length, 7);
  });

  ok("首次读取物化快照文件", () => {
    const snap = join(root, "snapshots", "events.snapshot.json");
    assert.ok(existsSync(snap), "snapshot 应存在");
    const parsed = JSON.parse(readFileSync(snap, "utf8"));
    assert.equal(parsed.tasks.length, 400);
    assert.ok(parsed.throughOffset > 0);
    assert.ok(parsed.throughLine > 1000);
  });

  ok("尾部增量能叠加到快照", () => {
    const before = loadEventState(root).tasks.find((t) => t.id === "t-399");
    assert.equal(before.status, "done");
    appendEventLine(root, {
      ts: new Date(base + 999999).toISOString(),
      actor: "smoke",
      type: "task.updated",
      data: { id: "t-399", status: "open", note: "重开" },
    });
    resetEventCache();
    const after = loadEventState(root).tasks.find((t) => t.id === "t-399");
    assert.equal(after.status, "open");
  });

  ok("归档后任务和最近事件不丢", () => {
    resetEventCache();
    const result = archiveEvents(root);
    assert.ok(result && result.lines > 1000);
    assert.ok(existsSync(result.archive));
    resetEventCache();
    const state = loadEventState(root);
    assert.equal(state.tasks.length, 400);
    assert.ok(state.events.some((event) => event.type === "event.archived"));
    const current = readAllEvents(root);
    assert.equal(current.length, 1); // 只剩 event.archived
    assert.equal(current[0].type, "event.archived");
  });

  // ---------------- job 租约 ----------------
  const jobsRoot = join(root, "jobcase");
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  writeJob(jobsRoot, {
    id: "j-stale",
    title: "stale",
    command: "echo hi",
    cwd: root,
    logPath: join(jobsRoot, "j-stale.log"),
    status: "running",
    startedAt: old,
    heartbeatAt: old,
    supervisorPid: deadPid,
    childPid: deadPid,
  });
  writeJob(jobsRoot, {
    id: "j-alive",
    title: "alive",
    command: "echo hi",
    cwd: root,
    logPath: join(jobsRoot, "j-alive.log"),
    status: "running",
    startedAt: old,
    heartbeatAt: new Date().toISOString(),
    supervisorPid: process.pid,
  });
  writeJob(jobsRoot, {
    id: "j-orphan",
    title: "orphan",
    command: "echo hi",
    cwd: root,
    logPath: join(jobsRoot, "j-orphan.log"),
    status: "running",
    startedAt: old,
    heartbeatAt: old,
    supervisorPid: deadPid,
    childPid: process.pid,
  });
  writeJob(jobsRoot, {
    id: "j-legacy",
    title: "legacy",
    command: "echo hi",
    cwd: root,
    logPath: join(jobsRoot, "j-legacy.log"),
    status: "running",
    startedAt: old,
  });

  ok("job stale/orphaned/legacy 判定", () => {
    const events = [];
    const changed = reconcileJobs(jobsRoot, (type, data) => events.push({ type, data }));
    assert.equal(readJob(jobsRoot, "j-stale").status, "stale");
    assert.equal(readJob(jobsRoot, "j-orphan").status, "orphaned");
    assert.equal(readJob(jobsRoot, "j-alive").status, "running");
    assert.equal(readJob(jobsRoot, "j-legacy").status, "running");
    assert.equal(changed.length, 2);
    assert.deepEqual(events.map((e) => e.type).sort(), ["job.orphaned", "job.stale"]);
    assert.equal(listJobs(jobsRoot).length, 4);
    assert.ok(statSync(join(jobsRoot, "jobs", "j-stale.json")).size > 0);
  });

  ok("job 心跳字段写回后不再判死", () => {
    const job = readJob(jobsRoot, "j-stale");
    writeJob(jobsRoot, { ...job, status: "running", heartbeatAt: new Date().toISOString(), supervisorPid: process.pid });
    const changed = reconcileJobs(jobsRoot, () => {});
    assert.equal(changed.length, 0);
    assert.equal(readJob(jobsRoot, "j-stale").status, "running");
  });
} finally {
  resetEventCache();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响结果
  }
}

console.log(`\n${pass} PASS`);
if (process.exitCode) process.exit(process.exitCode);
