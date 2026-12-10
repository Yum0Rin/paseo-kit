export interface MemoryConfig {
  gateEnabled: boolean;
  warnCommitPct: number;
  highCommitPct: number;
  warnPhysPct: number;
  highPhysPct: number;
  refreshMs: number;
  topN: number;
}
export const MEMORY_DEFAULTS: MemoryConfig;
export function readMemoryConfig(): MemoryConfig;
export function writeMemoryConfig(patch: Partial<MemoryConfig>): MemoryConfig;

export interface MemorySnapshot {
  ts: string;
  source: "cim" | "os" | "os-only";
  physical: { totalGB: number; freeGB: number; usedPct: number };
  commit: { limitGB: number; freeGB: number; usedGB: number; usedPct: number } | null;
  pressure: "ok" | "warn" | "high" | "unknown";
  top: Array<{ name: string; count: number; privMB: number; wsMB: number }>;
  attribution: "process-name";
  gateEnabled: boolean;
  error?: string;
}
export function computePressure(
  cfg: MemoryConfig,
  physicalPct: number | null,
  commitPct: number | null,
): "ok" | "warn" | "high" | "unknown";
export function readMemorySnapshot(cfg?: MemoryConfig): Promise<MemorySnapshot>;
export function getCachedMemory(): MemorySnapshot | null;
export function refreshMemory(cfg?: MemoryConfig): Promise<MemorySnapshot>;
export function memoryGate(cfg: MemoryConfig, snap: MemorySnapshot | null): { allow: boolean; reason: string };