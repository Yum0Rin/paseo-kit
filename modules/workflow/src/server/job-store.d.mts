export interface JobRecord {
  id: string;
  title: string;
  command: string;
  cwd: string;
  logPath: string;
  status: "running" | "ok" | "failed" | "stale" | "orphaned";
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  supervisorPid?: number;
  childPid?: number;
  supervisorStartedAt?: string;
  heartbeatAt?: string;
  leaseUntil?: string;
  reason?: string;
  staleAt?: string;
  legacy?: boolean;
}

export const JOB_HEARTBEAT_MS: number;
export const JOB_STALE_MS: number;
export function jobFile(root: string, id: string): string;
export function readJob(root: string, id: string): JobRecord | null;
export function writeJob(root: string, job: JobRecord): JobRecord;
export function listJobs(root: string): JobRecord[];
export function isPidAlive(pid: number): boolean;
export function reconcileJobs(
  root: string,
  onEvent?: (type: string, data: Record<string, unknown>) => void,
  now?: number,
): Array<{ id: string; from: string; to: string; reason: string }>;
