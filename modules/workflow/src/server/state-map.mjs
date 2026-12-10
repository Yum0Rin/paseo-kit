/**
 * 状态真源注册表 + 只读一致性检查（server-only）。
 *
 * 真源层级（改状态前先对照这里，别再新增「第二份真相」）：
 *   1. `events.jsonl` —— 任务板与活动流的唯一真源；任务状态只能由事件折叠出来。
 *   2. `goals.json` / `relay.jsonl` / `jobs/*.json` / `provider-health.json` / `questions.jsonl`
 *      —— 各自领域的状态真源，只有一个模块写。
 *   3. `snapshots/`、`watchdog-state.json`、`names.json`、`summaries.json`、`attention.json`
 *      —— 派生/缓存，必须能从真源重建；删掉不能丢事实。
 *   4. `*.json` 配置（scheduler/relay/routing/memory）—— 人改或 UI 改，不参与状态折叠。
 *
 * `checkState()` 只读：不修快照、不清状态、不动 job；发现问题交给人工或对应模块自愈。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { projectTasksFromEvents, readAllEvents } from "./event-store.mjs";
import { JOB_HEARTBEAT_MS, listJobs } from "./job-store.mjs";
import { readWatchdogState } from "./watchdog.mjs";
import { readHealth } from "./provider-health.mjs";

export const STATE_MAP = [
  {
    path: "events.jsonl",
    kind: "source",
    owner: "server/event-store.mjs",
    format: "jsonl",
    rebuildable: false,
    description: "任务/会话/调度/接力全部审计事件；任务板由它折叠，禁止另存一份任务状态",
  },
  {
    path: "snapshots/events.snapshot.json",
    kind: "derived",
    owner: "server/event-store.mjs",
    format: "json",
    rebuildable: true,
    description: "事件快照 + 任务物化；偏移失效会被读取方自动重建",
  },
  {
    path: "goals.json",
    kind: "source",
    owner: "server/goals.ts",
    format: "json",
    rebuildable: false,
    description: "目标/里程碑/自动驱动状态",
  },
  {
    path: "relay.jsonl",
    kind: "audit",
    owner: "server/relay.ts",
    format: "jsonl",
    rebuildable: false,
    description: "接力账本（谁被接力到哪个 provider、成功与否）",
  },
  {
    path: "jobs",
    kind: "source",
    owner: "server/job-store.mjs",
    format: "dir",
    rebuildable: false,
    description: "长任务 job 状态；心跳与租约用于识别 stale/orphaned",
  },
  {
    path: "provider-health.json",
    kind: "state",
    owner: "server/provider-health.mjs",
    format: "json",
    rebuildable: true,
    description: "provider/model 熔断状态；可安全重置",
  },
  {
    path: "questions.jsonl",
    kind: "source",
    owner: "server/questions.ts",
    format: "jsonl",
    rebuildable: false,
    description: "agent 提问与回答",
  },
  {
    path: "watchdog-state.json",
    kind: "derived",
    owner: "server/watchdog.mjs",
    format: "json",
    rebuildable: true,
    description: "轮次外失联跟踪表；派生自 agent json + 事件",
  },
  {
    path: "names.json",
    kind: "cache",
    owner: "server/names.ts",
    format: "json",
    rebuildable: true,
    description: "会话/工作区显示名缓存",
  },
  {
    path: "summaries.json",
    kind: "cache",
    owner: "server/summarize.ts",
    format: "json",
    rebuildable: true,
    description: "会话摘要缓存（标题/目标/回执）",
  },
  {
    path: "attention.json",
    kind: "cache",
    owner: "server/attention.ts",
    format: "json",
    rebuildable: true,
    description: "注意力状态缓存",
  },
  {
    path: "scheduler.json",
    kind: "config",
    owner: "server/scheduler.ts",
    format: "json",
    rebuildable: true,
    description: "调度器配置（dryRun/autoDispatch/租约/并发）",
  },
  {
    path: "relay.json",
    kind: "config",
    owner: "server/relay.ts",
    format: "json",
    rebuildable: true,
    description: "接力配置（开关/冷却/候选）",
  },
  {
    path: "routing.json",
    kind: "config",
    owner: "server/quota.mjs",
    format: "json",
    rebuildable: true,
    description: "免费额度耗尽后的低倍率映射",
  },
  {
    path: "memory.json",
    kind: "config",
    owner: "server/memory.mjs",
    format: "json",
    rebuildable: true,
    description: "内存压力门闸配置",
  },
];

const ENTRY_BY_PATH = new Map(STATE_MAP.map((entry) => [entry.path, entry]));

function fullPath(root, relative) {
  return join(root, relative);
}

function statOf(root, relative) {
  try {
    const stat = statSync(fullPath(root, relative));
    return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs, isDir: stat.isDirectory() };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, isDir: false };
  }
}

function countLines(text) {
  if (!text) return 0;
  let lines = 0;
  for (const _ of text.split("\n")) lines++;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** 文件里的「记录数」：jsonl 行数 / 常见 map 的键数 / jobs 目录数。 */
export function recordsOf(root, relative, format) {
  const path = fullPath(root, relative);
  try {
    if (format === "jsonl") return countLines(readFileSync(path, "utf8"));
    if (format === "dir") {
      if (!existsSync(path)) return 0;
      return listJobs(root).length;
    }
    const data = readJsonFile(path);
    if (!data || typeof data !== "object") return 0;
    for (const key of ["tasks", "goals", "targets", "agents", "questions", "entries"]) {
      if (data[key] && typeof data[key] === "object") return Object.keys(data[key]).length;
    }
    return Object.keys(data).length;
  } catch {
    return 0;
  }
}

/** 状态清单（只读）：文件是否存在、大小、修改时间、记录数、是否可重建。 */
export function describeStates(root) {
  return STATE_MAP.map((entry) => {
    const stat = statOf(root, entry.path);
    let error;
    if (entry.format === "json" && stat.exists) {
      try {
        JSON.parse(readFileSync(fullPath(root, entry.path), "utf8"));
      } catch (e) {
        error = `JSON 解析失败：${e?.message ?? e}`;
      }
    }
    return {
      ...entry,
      exists: stat.exists,
      size: stat.size,
      mtime: stat.mtimeMs ? new Date(stat.mtimeMs).toISOString() : null,
      records: stat.exists ? recordsOf(root, entry.path, entry.format) : 0,
      error,
    };
  });
}

function agentIds(agentsRoot) {
  const ids = new Set();
  try {
    for (const sub of readdirSync(agentsRoot, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      let files;
      try {
        files = readdirSync(join(agentsRoot, sub.name));
      } catch {
        continue;
      }
      for (const name of files) {
        if (name.endsWith(".json")) ids.add(name.slice(0, -5));
      }
    }
  } catch {
    // agents 目录读不到 = 无法核对，检查项跳过
  }
  return ids;
}

function agentStatus(agentsRoot, id) {
  try {
    for (const sub of readdirSync(agentsRoot, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const file = join(agentsRoot, sub.name, `${id}.json`);
      if (!existsSync(file)) continue;
      const meta = readJsonFile(file) ?? {};
      return { exists: true, lastStatus: typeof meta.lastStatus === "string" ? meta.lastStatus : null };
    }
  } catch {
    // 忽略
  }
  return { exists: false, lastStatus: null };
}

function sameTask(a, b) {
  return (
    a.id === b.id &&
    a.status === b.status &&
    (a.owner ?? "") === (b.owner ?? "") &&
    Number(a.attempts ?? 0) === Number(b.attempts ?? 0)
  );
}

/**
 * 只读一致性检查。
 * @param {string} root workflow 根目录
 * @param {{deep?: boolean, now?: number, agentsRoot?: string}} options
 * @returns {{issues: Array<{level:"error"|"warn"|"info", code:string, path:string, message:string}>, counts: Record<string, number>}}
 */
export function checkState(root, options = {}) {
  const { deep = false, now = Date.now(), agentsRoot = join(homedir(), ".paseo", "agents") } = options;
  const issues = [];
  const counts = {};
  const add = (level, code, path, message) => issues.push({ level, code, path, message });

  // 1) 事件 / 快照
  const eventsPath = fullPath(root, "events.jsonl");
  const eventsStat = statOf(root, "events.jsonl");
  const snapshot = readJsonFile(fullPath(root, "snapshots/events.snapshot.json"));
  let totalEvents = 0;
  if (eventsStat.exists) {
    try {
      totalEvents = countLines(readFileSync(eventsPath, "utf8"));
    } catch (error) {
      add("error", "EVENTS_UNREADABLE", "events.jsonl", `读不了事件文件：${error?.message ?? error}`);
    }
  }
  counts.events = totalEvents;
  if (snapshot) {
    counts.snapshotTasks = Array.isArray(snapshot.tasks) ? snapshot.tasks.length : 0;
    if (typeof snapshot.throughOffset === "number" && snapshot.throughOffset > eventsStat.size) {
      add(
        "error",
        "SNAPSHOT_OFFSET",
        "snapshots/events.snapshot.json",
        `快照偏移 ${snapshot.throughOffset} 超过事件文件大小 ${eventsStat.size}（文件被截断/替换），下次读取会全量重建`,
      );
    }
    if (typeof snapshot.throughLine === "number" && snapshot.throughLine > totalEvents) {
      add(
        "error",
        "SNAPSHOT_LINE",
        "snapshots/events.snapshot.json",
        `快照行号 ${snapshot.throughLine} 超过事件文件行数 ${totalEvents}`,
      );
    }
    if (deep) {
      try {
        const truth = projectTasksFromEvents(readAllEvents(root));
        const fast = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
        const fastById = new Map(fast.map((task) => [task.id, task]));
        const truthById = new Map(truth.map((task) => [task.id, task]));
        const diffs = [];
        for (const task of truth) {
          const other = fastById.get(task.id);
          if (!other) diffs.push(`快照缺 ${task.id}`);
          else if (!sameTask(task, other)) diffs.push(`${task.id}: 快照 ${other.status}/${other.owner ?? "-"} ≠ 事件 ${task.status}/${task.owner ?? "-"}`);
        }
        for (const task of fast) if (!truthById.has(task.id)) diffs.push(`快照多 ${task.id}`);
        counts.tasksFromEvents = truth.length;
        if (diffs.length) {
          add("error", "SNAPSHOT_TASKS", "snapshots/events.snapshot.json", `任务物化与事件折叠不一致（${diffs.length} 处）：${diffs.slice(0, 5).join("；")}`);
        }
      } catch (error) {
        add("error", "EVENTS_FOLD_FAILED", "events.jsonl", `事件折叠失败：${error?.message ?? error}`);
      }
    }
  } else if (eventsStat.exists) {
    counts.snapshotTasks = 0;
  }

  // 2) job 心跳（只报不改）
  try {
    const jobs = listJobs(root);
    counts.jobs = jobs.length;
    const running = jobs.filter((job) => job.status === "running");
    counts.jobsRunning = running.length;
    for (const job of running) {
      const beat = Date.parse(job.heartbeatAt ?? job.supervisorStartedAt ?? job.startedAt ?? "");
      if (!Number.isFinite(beat)) {
        add("warn", "JOB_NO_HEARTBEAT", `jobs/${job.id}.json`, "running 但没有心跳字段（legacy），无人对账时会一直显示运行中");
      } else if (now - beat > 2 * JOB_HEARTBEAT_MS) {
        add("warn", "JOB_STALE_RUNNING", `jobs/${job.id}.json`, `running 但心跳已停 ${Math.round((now - beat) / 1000)}s，建议跑 wf job list 触发对账`);
      }
      if (job.childPid && job.childPid !== job.supervisorPid) {
        try {
          process.kill(job.childPid, 0);
        } catch (error) {
          if (error?.code !== "EPERM") {
            add("warn", "JOB_CHILD_GONE", `jobs/${job.id}.json`, `子进程 ${job.childPid} 已不存在，状态仍是 running`);
          }
        }
      }
    }
  } catch (error) {
    add("warn", "JOBS_UNREADABLE", "jobs", `job 列表读取失败：${error?.message ?? error}`);
  }

  // 3) 目标
  const goalsFile = readJsonFile(fullPath(root, "goals.json"));
  if (goalsFile?.goals && typeof goalsFile.goals === "object") {
    const goalIds = Object.keys(goalsFile.goals);
    counts.goals = goalIds.length;
    const ids = agentIds(agentsRoot);
    const deepAgentCheck = ids.size > 0 || existsSync(agentsRoot);
    for (const [id, goal] of Object.entries(goalsFile.goals)) {
      const status = goal?.status;
      if (status !== "active" && status !== "paused") continue;
      const owner = goal?.ownerAgentId ?? id;
      if (deepAgentCheck && !ids.has(owner)) {
        add("warn", "GOAL_AGENT_MISSING", "goals.json", `目标 ${id} 的会话 ${owner} 已不存在，状态仍是 ${status}`);
      }
      const since = typeof goal?.activeSince === "string" ? Date.parse(goal.activeSince) : NaN;
      if (Number.isFinite(since) && now - since > 2 * 3600_000) {
        add("warn", "GOAL_STALE_TIMER", "goals.json", `目标 ${id} 的 activeSince 已 ${Math.round((now - since) / 3600_000)}h，疑似脏计时（>2h 会被 UI 视为脏标记）`);
      }
    }
  }

  // 4) watchdog 跟踪表
  try {
    const watchdog = readWatchdogState(root);
    const tracked = Object.keys(watchdog.agents ?? {});
    counts.watchdogTracked = tracked.length;
    for (const id of tracked) {
      const state = agentStatus(agentsRoot, id);
      if (!state.exists) {
        add("warn", "WATCHDOG_TRACKED_MISSING", "watchdog-state.json", `跟踪中的会话 ${id} 已不存在，下一轮巡检会写 gone`);
      } else if (state.lastStatus !== "running") {
        add("warn", "WATCHDOG_TRACKED_IDLE", "watchdog-state.json", `跟踪中的会话 ${id} lastStatus=${state.lastStatus}，下一轮巡检会写 recovered`);
      }
    }
  } catch (error) {
    add("warn", "WATCHDOG_UNREADABLE", "watchdog-state.json", `watchdog 状态读取失败：${error?.message ?? error}`);
  }

  // 5) 熔断
  try {
    const health = readHealth(root);
    const targets = Object.entries(health.targets ?? {});
    counts.breakers = targets.length;
    for (const [target, entry] of targets) {
      if (entry.state !== "open") continue;
      const until = Date.parse(entry.openUntil ?? "");
      if (Number.isFinite(until) && until <= now) {
        add("info", "BREAKER_HALF_OPEN", "provider-health.json", `${target} 冷却已结束（half_open），下一次会被重试`);
      } else if (Number.isFinite(Date.parse(entry.openedAt ?? "")) && now - Date.parse(entry.openedAt) > 24 * 3600_000) {
        add("warn", "BREAKER_STUCK", "provider-health.json", `${target} 已熔断超过 24h，确认 provider 是否还可用，必要时 wf provider reset`);
      }
    }
  } catch (error) {
    add("warn", "BREAKER_UNREADABLE", "provider-health.json", `熔断状态读取失败：${error?.message ?? error}`);
  }

  // 6) 配置自相矛盾
  try {
    const scheduler = readJsonFile(fullPath(root, "scheduler.json"));
    if (scheduler) {
      if (scheduler.autoDispatch === true && scheduler.dryRun === true) {
        add("info", "SCHEDULER_DRY_AUTODISPATCH", "scheduler.json", "autoDispatch=true 但 dryRun=true，实际不会派发；确认这是否本意");
      }
      for (const key of ["leaseMs", "pollMs", "maxAttempts", "maxConcurrent"]) {
        if (scheduler[key] !== undefined && !(Number(scheduler[key]) > 0)) {
          add("error", "SCHEDULER_BAD_VALUE", "scheduler.json", `${key}=${scheduler[key]} 不是正数`);
        }
      }
    }
    const relay = readJsonFile(fullPath(root, "relay.json"));
    if (relay && relay.enabled !== false && (!Array.isArray(relay.candidates) || relay.candidates.length === 0)) {
      add("warn", "RELAY_NO_CANDIDATES", "relay.json", "relay 开启但没有候选，失败时无法接力");
    }
  } catch (error) {
    add("warn", "CONFIG_UNREADABLE", "scheduler.json", `配置读取失败：${error?.message ?? error}`);
  }

  // 7) jsonl 损坏行
  for (const rel of ["relay.jsonl", "questions.jsonl"]) {
    const path = fullPath(root, rel);
    if (!existsSync(path)) continue;
    try {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      let bad = 0;
      for (const line of lines) {
        try {
          JSON.parse(line);
        } catch {
          bad++;
        }
      }
      if (bad) add("warn", "JSONL_BAD_LINES", rel, `${bad} 行无法解析（追加写可能被截断）`);
    } catch (error) {
      add("warn", "JSONL_UNREADABLE", rel, `读取失败：${error?.message ?? error}`);
    }
  }

  // 8) 残留临时文件
  try {
    for (const name of readdirSync(root)) {
      if (!name.endsWith(".tmp")) continue;
      const stat = statSync(join(root, name));
      if (now - stat.mtimeMs > 10 * 60_000) {
        add("warn", "TMP_LEFTOVER", name, `临时文件残留 ${Math.round((now - stat.mtimeMs) / 60_000)} 分钟`);
      }
    }
  } catch {
    // 忽略
  }

  return { issues, counts };
}
