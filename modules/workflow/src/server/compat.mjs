/**
 * 旧数据兼容层（2026-12-10，R6）
 *
 * 目的：把「缺字段补默认 / 旧版本识别」集中到一处，避免同一套默认值散落在
 * store.ts、event-store.mjs、goals.ts、job-store.mjs 里各写一份、逐渐漂移。
 *
 * 原则：
 *   - 只补默认值、只加派生标记，不覆盖已有值；
 *   - 幂等：normalize 两次结果一致；
 *   - 不写盘：调用方决定是否保存（读路径上只是内存归一化）；
 *   - 识别不了的记录返回 null 并给出原因，由调用方决定丢弃还是保留。
 *
 * 覆盖三类历史数据：
 *   - 任务：旧快照/外部导入可能缺 status/deps/priority/attempts/时间戳；
 *   - 目标：version 1 的 goals.json 没有 milestones 字段；
 *   - job：R1 之前创建的 job 没有 heartbeatAt/supervisorPid/childPid，只标 legacy，不判死。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const TASK_STATUSES = new Set(["open", "doing", "blocked", "needs_input", "done", "dropped"]);
const GOAL_STATUSES = new Set(["active", "paused", "complete", "blocked"]);
const EPOCH = new Date(0).toISOString();

function isObj(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/* ----------------------------- 任务 ----------------------------- */

/**
 * @param {unknown} raw
 * @returns {{ task: object | null, patched: string[], reason?: string }}
 */
export function normalizeTask(raw) {
  if (!isObj(raw)) return { task: null, patched: [], reason: "not-object" };
  if (typeof raw.id !== "string" || !raw.id) return { task: null, patched: [], reason: "no-id" };

  const task = { ...raw };
  const patched = [];
  const fill = (key, value) => {
    if (task[key] === undefined || task[key] === null) {
      task[key] = value;
      patched.push(key);
    }
  };

  if (typeof task.title !== "string" || !task.title) {
    task.title = "(未命名)";
    patched.push("title");
  }
  if (!TASK_STATUSES.has(task.status)) {
    task.status = "open";
    patched.push("status");
  }
  if (!Array.isArray(task.deps)) {
    task.deps = [];
    patched.push("deps");
  } else {
    task.deps = task.deps.map(String);
  }
  if (typeof task.priority !== "number" || !Number.isFinite(task.priority)) {
    task.priority = 0;
    patched.push("priority");
  }
  if (typeof task.attempts !== "number" || !Number.isFinite(task.attempts)) {
    task.attempts = 0;
    patched.push("attempts");
  }
  if (typeof task.createdAt !== "string" || !task.createdAt) {
    task.createdAt = EPOCH;
    patched.push("createdAt");
  }
  fill("updatedAt", task.createdAt);

  return { task, patched };
}

/* ----------------------------- 目标 ----------------------------- */

/**
 * @param {string} agentId
 * @param {unknown} raw
 * @returns {{ goal: object | null, patched: string[], reason?: string }}
 */
export function normalizeGoal(agentId, raw) {
  if (!isObj(raw)) return { goal: null, patched: [], reason: "not-object" };

  const goal = { ...raw };
  const patched = [];

  if (typeof goal.objective !== "string") {
    goal.objective = "";
    patched.push("objective");
  }
  if (!GOAL_STATUSES.has(goal.status)) {
    // 未知/缺失状态按 active 处理：旧目标大概率是还在跑的；暂停/完成会由后续事件覆盖。
    goal.status = "active";
    patched.push("status");
  }
  if (typeof goal.turnsUsed !== "number" || !Number.isFinite(goal.turnsUsed)) {
    goal.turnsUsed = 0;
    patched.push("turnsUsed");
  }
  if (!(typeof goal.maxTurns === "number" || goal.maxTurns === null)) {
    goal.maxTurns = null;
    patched.push("maxTurns");
  }
  if (typeof goal.timeUsedSeconds !== "number" || !Number.isFinite(goal.timeUsedSeconds)) {
    goal.timeUsedSeconds = 0;
    patched.push("timeUsedSeconds");
  }
  if (typeof goal.startedAt !== "string" || !goal.startedAt) {
    goal.startedAt = EPOCH;
    patched.push("startedAt");
  }
  if (typeof goal.updatedAt !== "string" || !goal.updatedAt) {
    goal.updatedAt = goal.startedAt;
    patched.push("updatedAt");
  }
  if (typeof goal.lastTickAt !== "number" || !Number.isFinite(goal.lastTickAt)) {
    goal.lastTickAt = 0;
    patched.push("lastTickAt");
  }
  if (typeof goal.provider !== "string") {
    goal.provider = "";
    patched.push("provider");
  }
  // v1 的 goals.json 没有 milestones 字段，读到就按空数组，避免下游 .length 崩。
  if (!Array.isArray(goal.milestones)) {
    goal.milestones = [];
    patched.push("milestones");
  }

  return { goal: Object.assign(goal, { agentId }), patched };
}

/* ----------------------------- job ----------------------------- */

/**
 * @param {unknown} raw
 * @returns {{ job: object | null, patched: string[], reason?: string }}
 */
export function normalizeJob(raw) {
  if (!isObj(raw)) return { job: null, patched: [], reason: "not-object" };
  if (typeof raw.id !== "string" || !raw.id) return { job: null, patched: [], reason: "no-id" };

  const job = { ...raw };
  const patched = [];

  if (typeof job.status !== "string") {
    job.status = "unknown";
    patched.push("status");
  }
  if (typeof job.startedAt !== "string") {
    job.startedAt = "";
    patched.push("startedAt");
  }
  const hasHeartbeat =
    typeof job.heartbeatAt === "string" ||
    Number.isInteger(job.supervisorPid) ||
    Number.isInteger(job.childPid);
  if (!hasHeartbeat && job.legacy !== true) {
    // 派生标记：旧 job 不能按 R1 的租约规则自动判死。
    job.legacy = true;
    patched.push("legacy");
  }

  return { job, patched };
}

/* --------------------------- 报告/规则 --------------------------- */

export function describeCompatRules() {
  return [
    "任务：缺 title/status/deps/priority/attempts/createdAt 时补默认（时间戳用 1970，不假装现在）",
    "目标：缺 objective/status/计数/时间戳时补默认；v1 无 milestones 按空数组",
    "job：无 heartbeatAt/supervisorPid/childPid 的旧 job 标 legacy，不参与自动判死",
    "所有归一化只补默认、不覆盖已有值，且幂等",
  ];
}

/**
 * 扫描当前落盘数据，统计各兼容规则命中次数，供 `wf compat` 展示。
 * 只读，不写盘。
 */
export function compatReport(root) {
  const report = {
    at: new Date().toISOString(),
    tasks: { scanned: 0, patched: 0, samples: [] },
    goals: { scanned: 0, patched: 0, samples: [] },
    jobs: { scanned: 0, patched: 0, samples: [] },
    rules: describeCompatRules(),
    totalPatched: 0,
  };

  const snapPath = join(root, "snapshots", "events.snapshot.json");
  if (existsSync(snapPath)) {
    try {
      const parsed = JSON.parse(readFileSync(snapPath, "utf8"));
      const list = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      for (const raw of list) {
        report.tasks.scanned += 1;
        const { patched } = normalizeTask(raw);
        if (patched.length) {
          report.tasks.patched += 1;
          if (report.tasks.samples.length < 5) report.tasks.samples.push({ id: raw?.id ?? "?", patched });
        }
      }
    } catch {
      // 快照坏了由 state check 报，不在兼容报告里重复喊
    }
  }

  const goalsPath = join(root, "goals.json");
  if (existsSync(goalsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(goalsPath, "utf8"));
      const goals = parsed?.goals && typeof parsed.goals === "object" ? parsed.goals : {};
      for (const [agentId, raw] of Object.entries(goals)) {
        report.goals.scanned += 1;
        const { patched } = normalizeGoal(agentId, raw);
        if (patched.length) {
          report.goals.patched += 1;
          if (report.goals.samples.length < 5) report.goals.samples.push({ id: agentId, patched });
        }
      }
    } catch {
      // 同上
    }
  }

  const jobsDir = join(root, "jobs");
  if (existsSync(jobsDir)) {
    try {
      for (const name of readdirSync(jobsDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const raw = JSON.parse(readFileSync(join(jobsDir, name), "utf8"));
          report.jobs.scanned += 1;
          const { patched } = normalizeJob(raw);
          if (patched.length) {
            report.jobs.patched += 1;
            if (report.jobs.samples.length < 5) report.jobs.samples.push({ id: raw?.id ?? name, patched });
          }
        } catch {
          // 单个 job 坏文件由 state check / reconcile 处理
        }
      }
    } catch {
      // 目录读不到就跳过
    }
  }

  report.totalPatched = report.tasks.patched + report.goals.patched + report.jobs.patched;
  return report;
}
