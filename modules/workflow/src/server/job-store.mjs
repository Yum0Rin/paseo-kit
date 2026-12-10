/**
 * job 状态与租约（server-only）。
 *
 * wf.mjs 的 job supervisor 是 detached 进程；本模块给 job 加心跳与孤儿回收：
 * - supervisor 每 30s 写 heartbeatAt
 * - job list/show 时若超过 2 分钟无心跳且进程不存在 → stale / orphaned
 * - 改前创建的旧 job（没有 heartbeat/pids）只标 legacy，不自动判死
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeJob } from "./compat.mjs";

export const JOB_HEARTBEAT_MS = 30_000;
export const JOB_STALE_MS = 2 * JOB_HEARTBEAT_MS;

function jobsDir(root) {
  return join(root, "jobs");
}

export function jobFile(root, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`非法 job id：${id}`);
  return join(jobsDir(root), `${id}.json`);
}

export function readJob(root, id) {
  const file = jobFile(root, id);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    // 旧 job 缺心跳字段时由兼容层标 legacy，避免被租约规则误判 stale。
    return normalizeJob(parsed).job;
  } catch {
    return null;
  }
}

export function writeJob(root, job) {
  const dir = jobsDir(root);
  mkdirSync(dir, { recursive: true });
  const file = jobFile(root, job.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, `${JSON.stringify(job, null, 2)}\n`, "utf8");
    try {
      unlinkSync(tmp);
    } catch {
      // 忽略
    }
  }
  return job;
}

export function listJobs(root) {
  const dir = jobsDir(root);
  if (!existsSync(dir)) return [];
  const jobs = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    const job = readJob(root, id);
    if (job) jobs.push(job);
  }
  return jobs.sort((a, b) => String(a.startedAt ?? "").localeCompare(String(b.startedAt ?? "")));
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程存在但没权限发信号，仍算活着
    return Boolean(error && error.code === "EPERM");
  }
}

/**
 * 对 running job 做一次对账。
 * @param {(type:string, data:Record<string,unknown>)=>void} onEvent 写事件回调（job.stale / job.orphaned）
 * @returns 本次状态变化的 job 列表
 */
export function reconcileJobs(root, onEvent = () => {}, now = Date.now()) {
  const changed = [];
  for (const job of listJobs(root)) {
    if (job.status !== "running") continue;
    const hasHeartbeat =
      typeof job.heartbeatAt === "string" ||
      Number.isInteger(job.supervisorPid) ||
      Number.isInteger(job.childPid);
    if (!hasHeartbeat) {
      // 改前旧 job：没有心跳字段，不自动判死，交给人工看；不写盘，保持原样
      continue;
    }

    const beatMs = Date.parse(job.heartbeatAt ?? job.supervisorStartedAt ?? job.startedAt ?? "");
    if (Number.isFinite(beatMs) && now - beatMs <= JOB_STALE_MS) continue;

    const supervisorAlive = isPidAlive(job.supervisorPid);
    if (supervisorAlive) continue; // 心跳慢但 supervisor 还在，先不动

    const childAlive = isPidAlive(job.childPid);
    const status = childAlive ? "orphaned" : "stale";
    const reason = childAlive
      ? "supervisor 已退出，子进程仍在运行；无人写回最终状态"
      : "心跳超时且 supervisor/子进程都不存在";
    const finishedAt = new Date(now).toISOString();
    const next = {
      ...job,
      status,
      finishedAt,
      staleAt: finishedAt,
      reason,
      durationMs: Number.isFinite(Date.parse(job.startedAt ?? "")) ? now - Date.parse(job.startedAt) : undefined,
    };
    writeJob(root, next);
    onEvent(status === "orphaned" ? "job.orphaned" : "job.stale", {
      id: job.id,
      title: job.title,
      reason,
      supervisorPid: job.supervisorPid,
      childPid: job.childPid,
      lastHeartbeatAt: job.heartbeatAt,
      logPath: job.logPath,
    });
    changed.push({ id: job.id, from: "running", to: status, reason });
  }
  return changed;
}
