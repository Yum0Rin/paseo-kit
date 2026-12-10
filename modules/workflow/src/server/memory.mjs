// 内存快照：物理走 node os，提交量走 Win32_OperatingSystem（KB 字段与系统语言无关）。
// 归因只到进程名聚合：agent json 无 pid（实测 378 个文件顶层与 runtimeInfo 均无），会话级归因未验证、不做。
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, totalmem, freemem } from "node:os";
import { join } from "node:path";

const root = join(homedir(), ".paseo", "workflow");
const cfgPath = join(root, "memory.json");

export const MEMORY_DEFAULTS = {
  gateEnabled: true,
  warnCommitPct: 85,
  highCommitPct: 95,
  warnPhysPct: 85,
  highPhysPct: 95,
  refreshMs: 15000,
  topN: 8,
};

export function readMemoryConfig() {
  if (!existsSync(cfgPath)) return { ...MEMORY_DEFAULTS };
  try {
    return { ...MEMORY_DEFAULTS, ...JSON.parse(readFileSync(cfgPath, "utf8")) };
  } catch {
    return { ...MEMORY_DEFAULTS };
  }
}

export function writeMemoryConfig(patch) {
  const cfg = { ...readMemoryConfig(), ...patch };
  mkdirSync(root, { recursive: true });
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  return cfg;
}

const gb = (kb) => Math.round((kb / 1024 / 1024) * 100) / 100;
const pct = (used, total) => (total > 0 ? Math.round((used / total) * 1000) / 10 : 0);

function psScript(topN) {
  return `
$os = Get-CimInstance Win32_OperatingSystem
$top = Get-Process | Group-Object ProcessName | ForEach-Object {
  [pscustomobject]@{
    name = $_.Name
    count = $_.Count
    privMB = [math]::Round(($_.Group | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB)
    wsMB = [math]::Round(($_.Group | Measure-Object WorkingSet64 -Sum).Sum / 1MB)
  }
} | Sort-Object privMB -Descending | Select-Object -First ${topN}
@{
  totalPhysKB = $os.TotalVisibleMemorySize
  freePhysKB = $os.FreePhysicalMemory
  commitLimitKB = $os.TotalVirtualMemorySize
  commitFreeKB = $os.FreeVirtualMemory
  top = @($top)
} | ConvertTo-Json -Depth 4 -Compress
`.trim();
}

function queryWindows(topN, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", psScript(topN)],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))),
    );
  });
}

export function computePressure(cfg, physicalPct, commitPct) {
  const levels = [];
  if (physicalPct != null) levels.push(physicalPct >= cfg.highPhysPct ? 2 : physicalPct >= cfg.warnPhysPct ? 1 : 0);
  if (commitPct != null) levels.push(commitPct >= cfg.highCommitPct ? 2 : commitPct >= cfg.warnCommitPct ? 1 : 0);
  if (levels.length === 0) return "unknown";
  const max = Math.max(...levels);
  return max === 2 ? "high" : max === 1 ? "warn" : "ok";
}

export async function readMemorySnapshot(cfg = readMemoryConfig()) {
  const ts = new Date().toISOString();
  const physTotal = totalmem();
  const physFree = freemem();
  const physical = {
    totalGB: Math.round((physTotal / 1024 ** 3) * 100) / 100,
    freeGB: Math.round((physFree / 1024 ** 3) * 100) / 100,
    usedPct: pct(physTotal - physFree, physTotal),
  };
  let commit = null;
  let top = [];
  let source = "os";
  let error;
  if (process.platform === "win32") {
    try {
      const raw = await queryWindows(cfg.topN, 20000);
      const limitKB = Number(raw.commitLimitKB);
      const freeKB = Number(raw.commitFreeKB);
      commit = {
        limitGB: gb(limitKB),
        freeGB: gb(freeKB),
        usedGB: gb(limitKB - freeKB),
        usedPct: pct(limitKB - freeKB, limitKB),
      };
      top = (Array.isArray(raw.top) ? raw.top : []).map((p) => ({
        name: String(p.name),
        count: Number(p.count) || 1,
        privMB: Number(p.privMB) || 0,
        wsMB: Number(p.wsMB) || 0,
      }));
      source = "cim";
    } catch (e) {
      // CIM 拿不到时退化为仅物理：门闸按物理判，不因查询失败瞎猜提交量
      error = String(e && e.message ? e.message : e).slice(0, 200);
      source = "os-only";
    }
  }
  return {
    ts,
    source,
    physical,
    commit,
    pressure: computePressure(cfg, physical.usedPct, commit ? commit.usedPct : null),
    top,
    attribution: "process-name",
    gateEnabled: cfg.gateEnabled,
    error,
  };
}

let cached = null;
export function getCachedMemory() {
  return cached;
}
export async function refreshMemory(cfg = readMemoryConfig()) {
  cached = await readMemorySnapshot(cfg);
  return cached;
}

// 软门闸只拦「high」；无快照时 fail-open 放行，避免插件刚启动就把所有派发拦死
export function memoryGate(cfg, snap) {
  if (!cfg.gateEnabled) return { allow: true, reason: "门闸已关闭" };
  if (!snap) return { allow: true, reason: "尚无内存快照，放行" };
  if (snap.pressure === "high") {
    const c = snap.commit ? `提交 ${snap.commit.usedPct}%` : "提交量未知";
    return { allow: false, reason: `内存压力 high（${c} / 物理 ${snap.physical.usedPct}%），暂停新派发` };
  }
  return { allow: true, reason: `压力 ${snap.pressure}` };
}