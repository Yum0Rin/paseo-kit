export interface WatchdogConfig {
  enabled: boolean;
  dryRun: boolean;
  allowReload: boolean;
  intervalMs: number;
  staleMs: number;
  legacyMaxAgeMs: number;
  confirmScans: number;
  reEmitMs: number;
  reconcileJobs: boolean;
  skipInternal: boolean;
}

export interface WatchdogAgentMeta {
  id: string;
  file: string;
  provider: string | null;
  cwd: string | null;
  workspaceId: string | null;
  title: string | null;
  lastStatus: string | null;
  requiresAttention: boolean;
  attentionReason: string | null;
  internal: boolean;
  archivedAt: string | null;
  updatedAt: unknown;
  lastActivityAt: unknown;
  lastUserMessageAt: unknown;
}

export interface WatchdogTrackedAgent {
  firstSeenAt: string;
  scans: number;
  lastSignalAt: string | null;
  provider: string | null;
  title: string | null;
  cwd: string | null;
  workspaceId: string | null;
  lastStatus: string | null;
  lastUserMessageAt: unknown;
  reason: string;
  emittedAt: string | null;
  reloadedAt: string | null;
}

export interface WatchdogState {
  version: 1;
  updatedAt: string | null;
  agents: Record<string, WatchdogTrackedAgent>;
  lastScan: {
    at: string;
    stats: Record<string, number>;
    tracked: number;
  } | null;
}

export interface WatchdogDecision {
  stale: boolean;
  legacy: boolean;
  reason: string;
  lastSignalAt: number | null;
  idleMs?: number;
  signals?: Record<string, number | null>;
}

export const WATCHDOG_DEFAULTS: Readonly<WatchdogConfig>;

export function watchdogStatePath(root: string): string;
export function readWatchdogConfig(root: string): WatchdogConfig;
export function readWatchdogState(root: string): WatchdogState;
export function buildAgentEventTimes(events: unknown[]): Map<string, number>;
export function readAgentMeta(file: string): WatchdogAgentMeta | null;
export function decideAgentStale(
  meta: WatchdogAgentMeta | null,
  input: {
    now: number;
    staleMs: number;
    legacyMaxAgeMs: number;
    skipInternal: boolean;
    mtimeMs?: number | null;
    lastEventMs?: number | null;
  },
): WatchdogDecision;
export function runWatchdogScan(options: {
  root: string;
  agentsRoot?: string;
  now?: number;
  cfg?: WatchdogConfig;
  state?: WatchdogState;
  reloadAgent?: ((meta: WatchdogAgentMeta) => Promise<unknown>) | null;
}): Promise<{
  stats: Record<string, number>;
  events: Array<{ type: string; data: Record<string, unknown> }>;
  state: WatchdogState;
}>;
export function initWatchdog(options: {
  root: string;
  getPaseo?: () => unknown;
  agentsRoot?: string;
  log?: (message: string) => void;
}): void;
export function disposeWatchdog(): void;
export function getWatchdogStatus(root: string): {
  enabled: boolean;
  dryRun: boolean;
  allowReload: boolean;
  intervalMs: number;
  staleMs: number;
  confirmScans: number;
  tracked: number;
  lastScan: WatchdogState["lastScan"];
  agents: Record<string, WatchdogTrackedAgent>;
};
