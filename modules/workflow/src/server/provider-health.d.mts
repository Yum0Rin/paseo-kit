export type FailureKind = "auth" | "quota" | "model" | "network" | "other";
export type BreakerState = "closed" | "open" | "half_open";

export interface HealthEntry {
  state: "closed" | "open";
  consecutiveFailures: number;
  failureKinds: Partial<Record<FailureKind, number>>;
  openedAt?: string | null;
  openUntil?: string | null;
  lastKind?: FailureKind | null;
  lastError?: string | null;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
}

export interface HealthState {
  version: 1;
  updatedAt: string | null;
  targets: Record<string, HealthEntry>;
}

export interface HealthGate {
  isOpen(provider: string, model: string): boolean;
  note(provider: string, model: string): string | null;
}

export const HEALTH_FILE: string;
export const HEALTH_THRESHOLDS: Record<FailureKind, number>;
export const HEALTH_OPEN_MS: Record<FailureKind, number>;

export function classifyFailure(message: unknown): FailureKind;
export function healthKey(provider: string, model: string): string;
export function readHealth(root: string, force?: boolean): HealthState;
export function targetState(
  root: string,
  provider: string,
  model: string,
  now?: number,
): HealthEntry & { state: BreakerState };
export function isOpen(root: string, provider: string, model: string, now?: number): boolean;
export function recordSuccess(root: string, provider: string, model: string): void;
export function recordFailure(
  root: string,
  provider: string,
  model: string,
  error: unknown,
): { kind: FailureKind; opened: boolean; failures: number; openUntil: string | null } | null;
export function healthGate(root: string, now?: number): HealthGate;
export function summarizeHealth(
  root: string,
  now?: number,
): Array<{
  target: string;
  state: BreakerState;
  consecutiveFailures: number;
  failureKinds: Partial<Record<FailureKind, number>>;
  openUntil: string | null;
  lastKind: FailureKind | null;
  lastError: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
}>;
export function resetHealth(root: string, filter?: string): string[];
