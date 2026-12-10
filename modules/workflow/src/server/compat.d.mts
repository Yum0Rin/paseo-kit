export interface NormalizeResult<T> {
  value: T | null;
  patched: string[];
  reason?: string;
}

export function normalizeTask(raw: unknown): { task: Record<string, unknown> | null; patched: string[]; reason?: string };
export function normalizeGoal(
  agentId: string,
  raw: unknown,
): { goal: (Record<string, unknown> & { agentId: string }) | null; patched: string[]; reason?: string };
export function normalizeJob(raw: unknown): { job: Record<string, unknown> | null; patched: string[]; reason?: string };

export function describeCompatRules(): string[];

export interface CompatSection {
  scanned: number;
  patched: number;
  samples: Array<{ id: string; patched: string[] }>;
}

export interface CompatReport {
  at: string;
  tasks: CompatSection;
  goals: CompatSection;
  jobs: CompatSection;
  rules: string[];
  totalPatched: number;
}

export function compatReport(root: string): CompatReport;
