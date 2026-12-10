#!/usr/bin/env node
// 工作流 CLI：与 workflow 插件共用 ~/.paseo/workflow/events.jsonl
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendEventLine,
  archiveEvents,
  loadEventState,
  newId,
  projectTasksFromEvents,
  readAllEvents,
} from "../server/event-store.mjs";
import {
  JOB_HEARTBEAT_MS,
  jobFile as jobPath,
  listJobs,
  readJob as readJobStore,
  reconcileJobs,
  writeJob,
} from "../server/job-store.mjs";
import { routeTask } from "../shared/routing.mjs";
import { projectWorklines, formatWorklines } from "../shared/worklines.mjs";
import { availableT1Models } from "../server/balance.mjs";
import { readQuotaState, ensureRoutingConfig } from "../server/quota.mjs";
import { healthGate, resetHealth, summarizeHealth } from "../server/provider-health.mjs";
import { checkState, describeStates, STATE_MAP } from "../server/state-map.mjs";
import { compatReport, describeCompatRules } from "../server/compat.mjs";
import { readMemorySnapshot, readMemoryConfig, writeMemoryConfig, memoryGate } from "../server/memory.mjs";

const root = join(homedir(), ".paseo", "workflow");
const eventsPath = join(root, "events.jsonl");
const jobsDir = join(root, "jobs");

function appendEvent(type, data, actor = "cli") {
  const event = { ts: new Date().toISOString(), actor, type, data };
  appendEventLine(root, event);
  return event;
}

/** 当前 agent 会话 id：Paseo 注入到派生 shell 的环境变量；用户在自己的终端手敲时没有，返回 undefined（事件里就不写该字段） */
function sessionAgentId() {
  const id = process.env.PASEO_AGENT_ID;
  return typeof id === "string" && id ? id : undefined;
}

function readEvents() {
  return loadEventState(root).events;
}

/**
 * 与 server/store.ts 共用同一份折叠实现。
 * 不传 events 时走快照 + 尾部增量，不再全量重放。
 */
function projectTasks(events) {
  if (events) return projectTasksFromEvents(events);
  return loadEventState(root).tasks;
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function reconcileJobsNow() {
  return reconcileJobs(root, (type, data) => appendEvent(type, data, "cli:job"));
}

function supervise(id) {
  const job = readJobStore(root, id);
  if (!job) {
    console.error(`没有这个 job：${id}`);
    process.exit(1);
  }
  const log = createWriteStream(job.logPath, { flags: "a" });
  const startedAt = new Date().toISOString();
  log.write(`\n===== ${startedAt} supervisor start =====\n`);

  let child = null;
  const patch = (extra) => {
    try {
      const current = readJobStore(root, id) ?? job;
      writeJob(root, { ...current, ...extra });
    } catch (error) {
      log.write(`job state write failed: ${error?.message ?? error}\n`);
    }
  };

  patch({
    supervisorPid: process.pid,
    supervisorStartedAt: startedAt,
    heartbeatAt: startedAt,
    leaseUntil: new Date(Date.now() + 3 * JOB_HEARTBEAT_MS).toISOString(),
  });

  const heartbeat = setInterval(() => {
    const now = new Date().toISOString();
    patch({
      heartbeatAt: now,
      leaseUntil: new Date(Date.now() + 3 * JOB_HEARTBEAT_MS).toISOString(),
      childPid: child?.pid,
    });
  }, JOB_HEARTBEAT_MS);

  const finish = (status, code, signal) => {
    clearInterval(heartbeat);
    const finishedAt = new Date().toISOString();
    const current = readJobStore(root, id) ?? job;
    const startedMs = Date.parse(current.startedAt ?? job.startedAt ?? "");
    writeJob(root, {
      ...current,
      status,
      exitCode: code,
      signal,
      finishedAt,
      heartbeatAt: finishedAt,
      durationMs: Number.isFinite(startedMs) ? Date.now() - startedMs : undefined,
    });
    appendEvent("job.finished", { id, status, exitCode: code, signal, logPath: job.logPath }, `job:${id}`);
    log.end(`===== supervisor end ${finishedAt} status=${status} =====\n`);
  };

  child = spawn(job.command, { shell: true, cwd: job.cwd, env: process.env, windowsHide: true });
  patch({ childPid: child.pid });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  child.on("error", (error) => {
    log.write(`spawn error: ${error.message}\n`);
    finish("failed", null, null);
  });
  child.on("exit", (code, signal) => finish(code === 0 ? "ok" : "failed", code, signal));
}

async function main() {
  const [domain, action] = process.argv.slice(2);
  const target = process.argv[4];

  if (domain === "run") {
    const sep = process.argv.indexOf("--");
    if (sep < 0) throw new Error('用法：run --timeout 120 -- <command>');
    const command = process.argv.slice(sep + 1).join(" ");
    const timeoutMs = Number(arg("timeout", "120")) * 1000;
    const started = Date.now();
    let output = "";
    let timedOut = false;
    const child = spawn(command, { shell: true, cwd: process.cwd(), env: process.env, windowsHide: true });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      appendEvent(
        "tool.run",
        {
          command,
          exitCode: code,
          timedOut,
          durationMs: Date.now() - started,
          tail: output.slice(-400),
        },
        arg("actor", "cli"),
      );
      process.exitCode = timedOut ? 124 : (code ?? 1);
    });
    return;
  }

  if (domain === "task" && action === "create") {
    const title = arg("title");
    if (!title) throw new Error('用法：task create --title "..."');
    const id = newId("t");
    // 强制自动选型：CLI 与插件共用同一份 routeTask，选型由系统决定
    ensureRoutingConfig();
    const routing = routeTask({ title, goal: arg("goal") }, availableT1Models(), readQuotaState(), healthGate(root));
    const priorityRaw = arg("priority");
    const priority = priorityRaw === undefined ? 0 : Number(priorityRaw);
    appendEvent(
      "task.created",
      { id, title, goal: arg("goal"), owner: arg("owner"), deps: [], priority: Number.isFinite(priority) ? priority : 0, routing },
      arg("actor", "cli"),
    );
    console.log(`${id}\t${routing.provider}/${routing.model} [${routing.tier}] · ${routing.reason}`);
    return;
  }

  if (domain === "task" && action === "list") {
    let tasks = projectTasks();
    const status = arg("status");
    if (status) tasks = tasks.filter((task) => task.status === status);
    if (tasks.length === 0) {
      console.log("（空）");
      return;
    }
    for (const task of tasks) {
      const owner = task.owner ? ` @${task.owner}` : "";
      const note = task.note ? ` | ${task.note}` : "";
      const route = task.routing ? ` · ${task.routing.provider}/${task.routing.model} [${task.routing.tier}]` : "";
      const sched = `${task.priority ? ` P${task.priority}` : ""}${task.attempts ? ` 重排${task.attempts}` : ""}${task.leaseUntil ? ` 租约至${task.leaseUntil.slice(11, 19)}` : ""}`;
      console.log(`${task.id} [${task.status}] ${task.title}${owner}${route}${sched}${note}`);
    }
    return;
  }

  if (domain === "task" && action === "claim") {
    if (!target) throw new Error("用法：task claim <id> [--owner x]");
    const allTasks = projectTasks();
    const task = allTasks.find((t) => t.id === target);
    if (!task) throw new Error(`没有这个任务：${target}`);
    // 依赖门闸：前置未完成/dropped 之外的一律拦截（与插件共用同一判定口径）
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const waiting = task.deps.filter((depId) => {
      if (depId === target) return true;
      const dep = byId.get(depId);
      return !dep || (dep.status !== "done" && dep.status !== "dropped");
    });
    if (waiting.length > 0) {
      const reason = `前置任务还没完成：${waiting.join(", ")}`;
      appendEvent("task.blocked", { id: target, reason }, arg("actor", "cli"));
      console.error(`不能认领 ${target}：${reason}`);
      process.exitCode = 2;
      return;
    }
    const leaseMs = 30 * 60 * 1000;
    appendEvent("task.claimed", { id: target, owner: arg("owner", "cli"), leaseUntil: new Date(Date.now() + leaseMs).toISOString(), agentId: sessionAgentId() }, arg("actor", "cli"));
    console.log(`已认领 ${target}`);
    return;
  }

  if (domain === "task" && action === "update") {
    if (!target) throw new Error("用法：task update <id> [--status s] [--note n]");
    appendEvent("task.updated", { id: target, status: arg("status"), note: arg("note") }, arg("actor", "cli"));
    console.log(`已更新 ${target}`);
    return;
  }

  if (domain === "task" && action === "priority") {
    if (!target) throw new Error("用法：task priority <id> --priority N");
    const priority = Number(arg("priority"));
    if (!Number.isFinite(priority)) throw new Error("--priority 必须是数字");
    appendEvent("task.priority_set", { id: target, priority }, arg("actor", "cli"));
    console.log(`已设 ${target} 优先级 ${priority}`);
    return;
  }

  if (domain === "task" && action === "done") {
    const receipt = arg("receipt");
    if (!target || !receipt) throw new Error('用法：task done <id> --receipt "改动/验证/遗留" [--evidence "..."] [--pr "..."]');
    const evidence = arg("evidence");
    const pr = arg("pr");
    appendEvent("task.done", { id: target, receipt, evidence, pr, agentId: sessionAgentId() }, arg("actor", "cli"));
    // 完成解锁：把依赖已全满足、且因前置未完成而 blocked 的下游放回 open
    const after = projectTasks();
    const byId = new Map(after.map((t) => [t.id, t]));
    for (const task of after) {
      if (task.status !== "blocked") continue;
      if (task.blockedReason && !task.blockedReason.includes("前置")) continue;
      const waiting = task.deps.filter((depId) => {
        const dep = byId.get(depId);
        return !dep || (dep.status !== "done" && dep.status !== "dropped");
      });
      if (waiting.length === 0) appendEvent("task.updated", { id: task.id, status: "open", clearBlockedReason: true }, "cli:unlock");
    }
    console.log(`已完成 ${target}${evidence ? " · 已标可交付" : " · 缺验证证据，未进可交付队列"}`);
    return;
  }

  if (domain === "task" && action === "deliver") {
    const evidence = arg("evidence");
    if (!target || !evidence) throw new Error('用法：task deliver <id> --evidence "验证证据" [--pr "..."]');
    appendEvent("task.review_ready", { id: target, evidence, pr: arg("pr"), agentId: sessionAgentId() }, arg("actor", "cli"));
    console.log(`已标可交付 ${target}`);
    return;
  }

  if (domain === "task" && action === "delivered") {
    if (!target) throw new Error("用法：task delivered <id> [--pr ...]");
    appendEvent("task.delivered", { id: target, pr: arg("pr") }, arg("actor", "cli"));
    console.log(`已确认交付 ${target}`);
    return;
  }

  if (domain === "task" && action === "message") {
    const text = arg("text");
    if (!target || !text) throw new Error('用法：task message <id> --text "留言" [--from x]');
    const msgId = newId("m");
    appendEvent("task.message", { id: target, msgId, from: arg("from", "cli"), text }, arg("actor", "cli"));
    console.log(`已留言到 ${target} · ${msgId}`);
    return;
  }

  if (domain === "task" && action === "inbox") {
    if (!target) throw new Error("用法：task inbox <id> [--reader x]");
    const task = projectTasks().find((t) => t.id === target);
    if (!task) throw new Error(`没有这个任务：${target}`);
    const reader = arg("reader", "cli");
    const msgs = task.messages ?? [];
    if (msgs.length === 0) {
      console.log("（暂无留言）");
      return;
    }
    const unread = msgs.filter((m) => !m.deliveredTo.includes(reader));
    for (const m of msgs) console.log(`[${m.from}] ${m.text}${m.deliveredTo.includes(reader) ? "" : "（新）"}`);
    if (unread.length) appendEvent("task.message_delivered", { id: target, agentId: reader, msgIds: unread.map((m) => m.msgId) }, "cli:inbox");
    return;
  }

  if (domain === "provider" && action === "health") {
    const rows = summarizeHealth(root);
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    if (rows.length === 0) {
      console.log("（没有熔断记录）");
      return;
    }
    for (const row of rows) {
      const kinds = Object.entries(row.failureKinds).map(([k, v]) => `${k}:${v}`).join(",");
      console.log(
        `${row.target}\t[${row.state}]\t连续失败${row.consecutiveFailures}${kinds ? ` (${kinds})` : ""}${row.openUntil ? ` 至 ${row.openUntil}` : ""}${row.lastError ? ` · ${row.lastError.slice(0, 80)}` : ""}`,
      );
    }
    return;
  }

  if (domain === "provider" && action === "reset") {
    const removed = resetHealth(root, target);
    console.log(removed.length ? `已清除熔断：${removed.join(", ")}` : "（没有匹配的熔断记录）");
    return;
  }

  if (domain === "state" && action === "status") {
    const rows = describeStates(root);
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    for (const row of rows) {
      const size = row.exists ? `${(row.size / 1024).toFixed(1)}KB` : "缺失";
      const when = row.mtime ? row.mtime.slice(0, 19).replace("T", " ") : "-";
      console.log(
        `${row.path}\t[${row.kind}]${row.rebuildable ? " 可重建" : " 真源"}\trecords=${row.records}\t${size}\t${when}\t${row.owner}${row.error ? `\t!! ${row.error}` : ""}`,
      );
    }
    return;
  }

  if (domain === "state" && action === "map") {
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(STATE_MAP, null, 2));
      return;
    }
    for (const row of STATE_MAP) {
      console.log(`${row.path}\t${row.kind}\t${row.rebuildable ? "可重建" : "真源"}\t${row.owner}\t${row.description}`);
    }
    return;
  }

  if (domain === "state" && action === "check") {
    const deep = process.argv.includes("--deep");
    const result = checkState(root, { deep });
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const issue of result.issues) {
        console.log(`[${issue.level}] ${issue.code}\t${issue.path}\t${issue.message}`);
      }
      const errors = result.issues.filter((issue) => issue.level === "error").length;
      const warns = result.issues.filter((issue) => issue.level === "warn").length;
      const infos = result.issues.filter((issue) => issue.level === "info").length;
      console.log(`状态自检：error=${errors} warn=${warns} info=${infos}${deep ? "（deep）" : ""} counts=${JSON.stringify(result.counts)}`);
    }
    if (result.issues.some((issue) => issue.level === "error")) process.exitCode = 1;
    return;
  }

  if (domain === "compat") {
    if (action === "rules") {
      for (const rule of describeCompatRules()) console.log(`- ${rule}`);
      return;
    }
    const report = compatReport(root);
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`兼容扫描 ${report.at}`);
    console.log(`任务：扫描 ${report.tasks.scanned}，补默认 ${report.tasks.patched}`);
    console.log(`目标：扫描 ${report.goals.scanned}，补默认 ${report.goals.patched}`);
    console.log(`job：扫描 ${report.jobs.scanned}，标 legacy/补默认 ${report.jobs.patched}`);
    for (const [section, data] of Object.entries({ tasks: report.tasks, goals: report.goals, jobs: report.jobs })) {
      for (const sample of data.samples) console.log(`  [${section}] ${sample.id}: ${sample.patched.join(", ")}`);
    }
    return;
  }

  if (domain === "lines") {
    console.log(formatWorklines(projectWorklines(projectTasks())));
    return;
  }

  if (domain === "deliverables") {
    const ready = projectTasks().filter((t) => t.reviewReady && !t.delivered);
    if (ready.length === 0) {
      console.log("（暂无可交付任务）");
      return;
    }
    console.log(`# 可交付清单（${ready.length}）\n`);
    for (const t of ready) {
      console.log(`- [ ] ${t.id} ${t.title}`);
      if (t.pr) console.log(`  - PR: ${t.pr}`);
      if (t.evidence) console.log(`  - 验证: ${t.evidence}`);
    }
    return;
  }

  if (domain === "job" && action === "run") {
    const sep = process.argv.indexOf("--");
    if (sep < 0) throw new Error('用法：job run --title "..." -- <command>');
    const command = process.argv.slice(sep + 1).join(" ");
    const id = newId("j");
    const startedAt = new Date().toISOString();
    const job = {
      id,
      title: arg("title", command.slice(0, 60)),
      command,
      cwd: process.cwd(),
      logPath: join(jobsDir, `${id}.log`),
      status: "running",
      startedAt,
      heartbeatAt: startedAt,
      leaseUntil: new Date(Date.now() + 3 * JOB_HEARTBEAT_MS).toISOString(),
    };
    writeJob(root, job);
    appendEvent("job.started", { id, title: job.title, command, logPath: job.logPath, owner: arg("actor", "cli") }, arg("actor", "cli"));
    const supervisor = spawn(process.execPath, [fileURLToPath(import.meta.url), "__supervise", id], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    const launched = readJobStore(root, id) ?? job;
    writeJob(root, { ...launched, supervisorPid: supervisor.pid, heartbeatAt: new Date().toISOString() });
    supervisor.unref();
    console.log(`${id}\nlog: ${job.logPath}`);
    return;
  }

  if (domain === "job" && action === "list") {
    const changes = reconcileJobsNow();
    for (const change of changes) console.error(`对账：${change.id} ${change.from} → ${change.to}（${change.reason}）`);
    const jobs = listJobs(root);
    if (jobs.length === 0) {
      console.log("（空）");
      return;
    }
    for (const job of jobs) {
      const beatSource = job.heartbeatAt ?? job.supervisorStartedAt;
      const beatMs = beatSource ? Date.parse(beatSource) : Number.NaN;
      const beat = Number.isFinite(beatMs) ? `${Math.max(0, Math.round((Date.now() - beatMs) / 1000))}s 前心跳` : "无心跳";
      const legacy = !job.heartbeatAt && !job.supervisorPid && !job.childPid ? " · legacy（不自动判死）" : "";
      const pids = job.supervisorPid || job.childPid ? ` · pid ${job.supervisorPid ?? "-"}/${job.childPid ?? "-"}` : "";
      console.log(`${job.id} [${job.status}] ${job.title} · ${job.startedAt} · ${beat}${pids}${legacy}`);
    }
    return;
  }

  if (domain === "job" && action === "show") {
    if (!target) throw new Error("用法：job show <id>");
    reconcileJobsNow();
    const job = readJobStore(root, target);
    console.log(job ? JSON.stringify(job, null, 2) : "没有这个 job");
    return;
  }

  if (domain === "scheduler" && action === "status") {
    const cfgPath = join(root, "scheduler.json");
    const defaults = { enabled: true, dryRun: true, autoDispatch: false, leaseMs: 1800000, maxAttempts: 3, pollMs: 30000, maxConcurrent: 2 };
    const cfg = existsSync(cfgPath) ? { ...defaults, ...JSON.parse(readFileSync(cfgPath, "utf8")) } : defaults;
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }

  if (domain === "scheduler" && (action === "set" || action === "on" || action === "off")) {
    const cfgPath = join(root, "scheduler.json");
    const defaults = { enabled: true, dryRun: true, autoDispatch: false, leaseMs: 1800000, maxAttempts: 3, pollMs: 30000, maxConcurrent: 2 };
    const cfg = existsSync(cfgPath) ? { ...defaults, ...JSON.parse(readFileSync(cfgPath, "utf8")) } : { ...defaults };
    if (action === "off") cfg.enabled = false;
    if (action === "on") cfg.enabled = true;
    if (arg("dry-run") !== undefined) cfg.dryRun = arg("dry-run") === "true";
    if (arg("auto-dispatch") !== undefined) cfg.autoDispatch = arg("auto-dispatch") === "true";
    if (arg("max-concurrent") !== undefined) cfg.maxConcurrent = Number(arg("max-concurrent"));
    mkdirSync(root, { recursive: true });
    writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    console.log(`调度器：enabled=${cfg.enabled} dryRun=${cfg.dryRun} autoDispatch=${cfg.autoDispatch} maxConcurrent=${cfg.maxConcurrent}（reload 后下次 tick 生效）`);
    return;
  }

  if (domain === "memory") {
    if (action === "gate") {
      if (target !== "on" && target !== "off") throw new Error("用法：memory gate on|off");
      const cfg = writeMemoryConfig({ gateEnabled: target === "on" });
      console.log(`内存门闸：gateEnabled=${cfg.gateEnabled}（下次派发判定生效）`);
      return;
    }
    if (action === "set") {
      const patch = {};
      for (const key of ["warn-commit", "high-commit", "warn-phys", "high-phys", "refresh-ms", "top-n"]) {
        const v = arg(key);
        if (v === undefined) continue;
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error(`--${key} 必须是数字`);
        patch[{ "warn-commit": "warnCommitPct", "high-commit": "highCommitPct", "warn-phys": "warnPhysPct", "high-phys": "highPhysPct", "refresh-ms": "refreshMs", "top-n": "topN" }[key]] = n;
      }
      const cfg = writeMemoryConfig(patch);
      console.log(`内存配置：warn=提交${cfg.warnCommitPct}%/物理${cfg.warnPhysPct}% high=提交${cfg.highCommitPct}%/物理${cfg.highPhysPct}% refresh=${cfg.refreshMs}ms`);
      return;
    }
    const cfg = readMemoryConfig();
    const snap = await readMemorySnapshot(cfg);
    const gate = memoryGate(cfg, snap);
    console.log(`压力 ${snap.pressure} · 来源 ${snap.source}`);
    console.log(`物理 ${snap.physical.totalGB - snap.physical.freeGB} / ${snap.physical.totalGB} GB（${snap.physical.usedPct}%）`);
    console.log(
      snap.commit
        ? `提交 ${snap.commit.usedGB} / ${snap.commit.limitGB} GB（${snap.commit.usedPct}%）`
        : "提交量未知（仅物理）",
    );
    console.log(`门闸 gateEnabled=${cfg.gateEnabled} · 判定 ${gate.allow ? "放行" : "拦截"}：${gate.reason}`);
    for (const p of snap.top) console.log(`  ${p.name} ×${p.count} · 私有 ${p.privMB} MB · 工作集 ${p.wsMB} MB`);
    if (snap.error) console.log(`查询降级：${snap.error}`);
    return;
  }

  if (domain === "event" && action === "tail") {
    const count = Number(arg("n", "20"));
    const events = process.argv.includes("--all") ? readAllEvents(root) : readEvents();
    for (const event of events.slice(-count)) console.log(`${event.ts} ${event.type} ${JSON.stringify(event.data)}`);
    return;
  }

  if (domain === "event" && action === "archive") {
    const result = archiveEvents(root);
    console.log(result ? `已归档 ${result.lines} 行 / ${result.bytes} 字节 → ${result.archive}` : "没有可归档的事件");
    return;
  }

  console.log(`wf.mjs — 工作流 CLI

  task create --title "..." [--goal "..."] [--owner x]
  task list [--status open|doing|blocked|needs_input|done|dropped]
  task claim <id> [--owner x]          前置未完成时拒绝认领
  task update <id> [--status s] [--note "..."]
  task priority <id> --priority N
  task done <id> --receipt "改动/验证/遗留" [--evidence "验证证据"] [--pr "..."]
                                       带 evidence 才进可交付队列
  task deliver <id> --evidence "..." [--pr "..."]   事后补证，标可交付
  task delivered <id> [--pr "..."]     确认已交付，移出待 review
  task message <id> --text "留言" [--from x]        给另一条线的 agent 留言
  task inbox <id> [--reader x]         读留言并标记已投递
  lines                                工作线视图（主线/支线缩进树 + 进度）
  deliverables                         导出可交付清单（markdown）
  job run --title "..." -- <command>   detached supervisor，每 30s 写心跳
  job list                           先对账：超 2 分钟无心跳且进程不存在 → stale/orphaned
  job show <id>
  run --timeout 120 -- <command>     带超时执行，并记一条 tool.run 事件
  scheduler status                    查看调度器配置
  scheduler on|off [--dry-run true|false] [--auto-dispatch true|false] [--max-concurrent N]
  memory                              内存快照：物理/提交/压力/门闸判定/top 进程
  memory gate on|off                  内存软门闸开关（高压拦新派发，不杀进程）
  memory set [--high-commit N] [--warn-commit N] [--high-phys N] [--warn-phys N] [--refresh-ms N] [--top-n N]
  event tail [--n 20]

事件日志：${eventsPath}`);
}

if (process.argv[2] === "__supervise") {
  supervise(process.argv[3]);
} else {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
