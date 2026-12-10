export interface StoredEvent {
  ts: string;
  actor: string;
  type: string;
  data: Record<string, unknown>;
}

export interface EventSnapshot {
  version: number;
  createdAt: string;
  throughOffset: number;
  throughLine: number;
  archivedTo?: string;
  tasks: unknown[];
  lastTurnTimes: Record<string, number>;
  recentEvents: StoredEvent[];
}

export interface EventState {
  tasks: unknown[];
  events: StoredEvent[];
  lastTurnTimes: Record<string, number>;
  snapshot: EventSnapshot | null;
  tailEvents: StoredEvent[];
  throughOffset: number;
  throughLine: number;
  tailBytes: number;
  fileSize: number;
  fileMtimeMs: number;
}

export const EVENTS_FILE: string;
export const SNAPSHOT_DIR: string;
export const SNAPSHOT_FILE: string;
export const PENDING_ARCHIVE: string;
export const LOCK_FILE: string;
export const RECENT_LIMIT: number;
export const SNAPSHOT_EVERY_EVENTS: number;
export const SNAPSHOT_EVERY_BYTES: number;

export function resetEventCache(): void;
export function newId(prefix: string): string;
export function createTaskState(): Map<string, unknown>;
export function applyTaskEvent(tasks: Map<string, unknown>, event: StoredEvent): void;
export function projectTasksFromState(tasks: Map<string, unknown>): unknown[];
export function projectTasksFromEvents(events: StoredEvent[]): unknown[];
export function readAllEvents(root: string): StoredEvent[];
export function loadEventState(root: string): EventState;
export function buildSnapshot(root: string): EventSnapshot;
export function appendEventLine(root: string, event: StoredEvent): StoredEvent;
export function archiveEvents(root: string): { archive: string; bytes: number; lines: number } | null;
