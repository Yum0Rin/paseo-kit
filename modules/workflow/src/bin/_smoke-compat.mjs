#!/usr/bin/env node
/**
 * R6 自检：旧数据兼容层。
 * 全部在临时目录跑，不读写真实 ~/.paseo/workflow。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compatReport,
  describeCompatRules,
  normalizeGoal,
  normalizeJob,
  normalizeTask,
} from "../server/compat.mjs";
import { readJob, writeJob } from "../server/job-store.mjs";

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    fail += 1;
    console.error(`FAIL ${name}: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

const root = mkdtempSync(join(tmpdir(), "paseo-wf-r6-"));

/* ----------------------------- 任务 ----------------------------- */

ok("完整任务不产生补丁", () => {
  const raw = {
    id: "t-1",
    title: "完整任务",
    status: "doing",
    deps: ["t-0"],
    priority: 2,
    attempts: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const { task, patched } = normalizeTask(raw);
  assert.deepEqual(patched, []);
  assert.equal(task.id, "t-1");
  assert.deepEqual(task.deps, ["t-0"]);
});

ok("缺字段任务补齐默认值", () => {
  const { task, patched } = normalizeTask({ id: "t-2" });
  assert.ok(patched.includes("title"));
  assert.ok(patched.includes("status"));
  assert.ok(patched.includes("deps"));
  assert.ok(patched.includes("priority"));
  assert.ok(patched.includes("attempts"));
  assert.ok(patched.includes("createdAt"));
  assert.equal(task.title, "(未命名)");
  assert.equal(task.status, "open");
  assert.deepEqual(task.deps, []);
  assert.equal(task.priority, 0);
  assert.equal(task.attempts, 0);
});

ok("任务归一化幂等", () => {
  const first = normalizeTask({ id: "t-3" });
  const second = normalizeTask(first.task);
  assert.deepEqual(second.patched, []);
  assert.deepEqual(second.task, first.task);
});

ok("非法任务返回 null 与原因", () => {
  assert.equal(normalizeTask(null).task, null);
  assert.equal(normalizeTask("x").reason, "not-object");
  assert.equal(normalizeTask({ title: "没有 id" }).reason, "no-id");
});

ok("非法 status 归到 open", () => {
  const { task, patched } = normalizeTask({ id: "t-4", status: "archived" });
  assert.equal(task.status, "open");
  assert.ok(patched.includes("status"));
});

/* ----------------------------- 目标 ----------------------------- */

ok("v1 目标缺 milestones 补空数组", () => {
  const { goal, patched } = normalizeGoal("a-1", {
    objective: "旧目标",
    status: "active",
    turnsUsed: 1,
    maxTurns: null,
    timeUsedSeconds: 10,
    startedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    lastTickAt: 1,
    provider: "glm",
  });
  assert.ok(patched.includes("milestones"));
  assert.deepEqual(goal.milestones, []);
  assert.equal(goal.agentId, "a-1");
  assert.equal(goal.turnsUsed, 1);
});

ok("目标已有值不被覆盖", () => {
  const { goal, patched } = normalizeGoal("a-2", {
    objective: "保留",
    status: "complete",
    turnsUsed: 7,
    maxTurns: 10,
    timeUsedSeconds: 99,
    startedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    lastTickAt: 2,
    provider: "deepseek",
    milestones: [{ id: "m1" }],
  });
  assert.deepEqual(patched, []);
  assert.equal(goal.status, "complete");
  assert.equal(goal.turnsUsed, 7);
  assert.equal(goal.milestones.length, 1);
});

ok("未知目标状态归到 active", () => {
  const { goal, patched } = normalizeGoal("a-3", {});
  assert.equal(goal.status, "active");
  assert.ok(patched.includes("status"));
  assert.equal(goal.maxTurns, null);
  assert.deepEqual(goal.milestones, []);
});

/* ----------------------------- job ----------------------------- */

ok("旧 job 无心跳标 legacy", () => {
  const { job, patched } = normalizeJob({ id: "j-old", status: "ok", startedAt: "2026-11-01T00:00:00.000Z" });
  assert.equal(job.legacy, true);
  assert.ok(patched.includes("legacy"));
});

ok("新 job 有心跳不标 legacy", () => {
  const { job, patched } = normalizeJob({
    id: "j-new",
    status: "running",
    startedAt: "2026-12-01T00:00:00.000Z",
    heartbeatAt: "2026-12-01T00:00:30.000Z",
  });
  assert.equal(job.legacy, undefined);
  assert.deepEqual(patched, []);
});

ok("job 归一化幂等", () => {
  const first = normalizeJob({ id: "j-x" });
  const second = normalizeJob(first.job);
  assert.deepEqual(second.patched, []);
  assert.equal(second.job.legacy, true);
});

ok("readJob 读到旧 job 自动带 legacy", () => {
  writeJob(root, { id: "j-legacy", status: "ok", startedAt: "2026-11-01T00:00:00.000Z" });
  const job = readJob(root, "j-legacy");
  assert.equal(job.legacy, true);
});

/* --------------------------- 报告 ----------------------------- */

ok("compatReport 统计临时数据", () => {
  mkdirSync(join(root, "snapshots"), { recursive: true });
  writeFileSync(
    join(root, "snapshots", "events.snapshot.json"),
    JSON.stringify({
      version: 1,
      tasks: [
        { id: "t-ok", title: "完整", status: "open", deps: [], priority: 0, attempts: 0, createdAt: "x", updatedAt: "x" },
        { id: "t-bad" },
      ],
    }),
  );
  writeFileSync(
    join(root, "goals.json"),
    JSON.stringify({
      version: 2,
      goals: {
        "a-v1": { objective: "v1", status: "active", turnsUsed: 0, maxTurns: null, timeUsedSeconds: 0, startedAt: "x", updatedAt: "x", lastTickAt: 0, provider: "glm" },
      },
    }),
  );
  const report = compatReport(root);
  assert.equal(report.tasks.scanned, 2);
  assert.equal(report.tasks.patched, 1);
  assert.equal(report.goals.scanned, 1);
  assert.equal(report.goals.patched, 1);
  assert.ok(report.jobs.scanned >= 1);
  assert.ok(report.totalPatched >= 3);
  assert.ok(report.rules.length >= 3);
});

ok("空目录报告全 0", () => {
  const empty = mkdtempSync(join(tmpdir(), "paseo-wf-r6-empty-"));
  const report = compatReport(empty);
  assert.equal(report.totalPatched, 0);
  assert.equal(report.tasks.scanned, 0);
  assert.equal(report.goals.scanned, 0);
  assert.equal(report.jobs.scanned, 0);
});

ok("兼容规则列表非空", () => {
  const rules = describeCompatRules();
  assert.ok(Array.isArray(rules));
  assert.ok(rules.length >= 3);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
