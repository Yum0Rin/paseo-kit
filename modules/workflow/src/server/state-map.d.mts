export type StateKind = "source" | "audit" | "state" | "derived" | "cache" | "config";
export type IssueLevel = "error" | "warn" | "info";

export interface StateDescriptor {
  path: string;
  kind: StateKind;
  owner: string;
  format: "json" | "jsonl" | "dir";
  rebuildable: boolean;
  description: string;
}

export interface StateDescription extends StateDescriptor {
  exists: boolean;
  size: number;
  mtime: string | null;
  records: number;
  error?: string;
}

export interface StateIssue {
  level: IssueLevel;
  code: string;
  path: string;
  message: string;
}

export const STATE_MAP: StateDescriptor[];
export function recordsOf(root: string, relative: string, format: "json" | "jsonl" | "dir"): number;
export function describeStates(root: string): StateDescription[];
export function checkState(
  root: string,
  options?: { deep?: boolean; now?: number; agentsRoot?: string },
): { issues: StateIssue[]; counts: Record<string, number> };
