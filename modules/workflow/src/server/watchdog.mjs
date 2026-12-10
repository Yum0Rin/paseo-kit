/**
 * watchdog：轮次外失联检测（server-only）。
 *
 * 为什么需要：relay 只在 `turn.after` 触发时才能发现失败/静默完成；如果 daemon 认为某一轮
 * 还活着（lastStatus=running）但会话其实已经卡死，就永远等不到 turn.after，也没人接力。
 * 这里独立按节奏巡检，用「多路生命证据」判活，避免把真在跑的长任务误杀：
 *   - agent json 的 updatedAt / lastActivityAt
 *   - agent json 文件的 mtime（daemon 每次写状态都会更新）
 *   - events.jsonl 里该 agent 最近一条事件（turn.finished / permission.* 等）
 * 三路里只要有一路在 staleMs 内更新过就判活。
 *
 * 默认 dryRun=true：只写 `watchdog.stale` 事件与状态文件，不做任何干预。
 * 真干预（reload 卡死会话）需要同时满足 dryRun=false 且 watchdog.json 里 allowReload=true。
 * reload 会打断正在进行的 turn，所以默认关着。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appendEventLine, loadEventState } from "./event-store.mjs";
import { reconcileJobs } from "./job-store.mjs";

export const WATCHDOG_DEFAULTS = Object.freeze({
  enabled: true,
  dryRun: true,
  allowReload: false,
  intervalMs: 60_000,
  staleMs: 10 * 60_000,
  legacyMaxAgeMs: 24 * 60 * 60_000,
  confirmScans: 2,
  reEmitMs: 30 * 60_000,
  reconcileJobs: true,
  skipInternal: true,
});

const CONFIG_FILE = "watchdog.json";
const STATE_FILE = "watchdog-state.json";

function configPath(root) {
  return join(root, CONFIG_FILE);
}

export function watchdogStatePath(root) {
  return join(root, STATE_FILE);
}

export function readWatchdogConfig(root) {
  const fallback = { ...WATCHDOG_DEFAULTS };
  const file = configPath(root);
  if (!existsSync(file)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) ?? {};
    const num = (key, min, max) => {
      const value = Number(raw[key]);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback[key];
    };
    return {
      enabled: raw.enabled !== false,
      dryRun: raw.dryRun !== false,
      allowReload: raw.allowReload === true,
      intervalMs: num("intervalMs", 10_000, 3_600_000),
      staleMs: num("staleMs", 60_000, 86_400_000),
      legacyMaxAgeMs: num("legacyMaxAgeMs", 3_600_000, 30 * 86_400_000),
      confirmScans: num("confirmScans", 1, 60),
      reEmitMs: num("reEmitMs", 60_000, 30 * 86_400_000),
      reconcileJobs: raw.reconcileJobs !== false,
      skipInternal: raw.skipInternal !== false,
    };
  } catch (error) {
    console.log(`[watchdog] 配置读取失败，用默认值：${error?.message ?? error}`);
    return fallback;
  }
}

export function readWatchdogState(root) {
  const empty = { version: 1, updatedAt: null, agents: {}, lastScan: null };
  const file = watchdogStatePath(root);
  if (!existsSync(file)) return empty;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) ?? {};
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      agents: raw.agents && typeof raw.agents === "object" ? raw.agents : {},
      lastScan: raw.lastScan ?? null,
    };
  } catch {
    return empty;
  }
}

function writeWatchdogState(root, state) {
  try {
    mkdirSync(root, { recursive: true });
    const file = watchdogStatePath(root);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    try {
      renameSync(tmp, file);
    } catch {
      writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      try {
        unlinkSync(tmp);
      } catch {
        // 忽略
      }
    }
  } catch (error) {
    console.log(`[watchdog] 状态落盘失败：${error?.message ?? error}`);
  }
}

function emit(root, type, data) {
  try {
    return appendEventLine(root, { ts: new Date().toISOString(), actor: "plugin:watchdog", type, data });
  } catch (error) {
    console.log(`[watchdog] 写事件失败 ${type}：${error?.message ?? error}`);
    return null;
  }
}

/** agent 最近一次事件时间；watchdog 自己的事件不算生命证据，否则会自我续命。 */
export function buildAgentEventTimes(events) {
  const map = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== "object") continue;
    if (typeof event.type === "string" && event.type.startsWith("watchdog.")) continue;
    const data = event.data && typeof event.data === "object" ? event.data : {};
    let id = typeof data.agentId === "string" ? data.agentId : null;
    if (!id && typeof event.actor === "string" && event.actor.startsWith("agent:")) {
      id = event.actor.slice("agent:".length);
    }
    if (!id) continue;
    const ts = Date.parse(event.ts);
    if (!Number.isFinite(ts)) continue;
    const prev = map.get(id);
    if (!prev || ts > prev) map.set(id, ts);
  }
  return map;
}

function walkJsonFiles(dir, out = [], depth = 3) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 1) walkJsonFiles(full, out, depth - 1);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(full);
    }
  }
  return out;
}

export function readAgentMeta(file) {
  try {
    const meta = JSON.parse(readFileSync(file, "utf8"));
    if (!meta || typeof meta.id !== "string") return null;
    return {
      id: meta.id,
      file,
      provider: typeof meta.provider === "string" ? meta.provider : null,
      cwd: typeof meta.cwd === "string" ? meta.cwd : null,
      workspaceId: typeof meta.workspaceId === "string" ? meta.workspaceId : null,
      title: typeof meta.title === "string" ? meta.title : null,
      lastStatus: typeof meta.lastStatus === "string" ? meta.lastStatus : null,
      requiresAttention: meta.requiresAttention === true,
      attentionReason: typeof meta.attentionReason === "string" ? meta.attentionReason : null,
      internal: meta.internal === true,
      archivedAt: typeof meta.archivedAt === "string" ? meta.archivedAt : null,
      updatedAt: meta.updatedAt ?? null,
      lastActivityAt: meta.lastActivityAt ?? null,
      lastUserMessageAt: meta.lastUserMessageAt ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * 纯判定，方便自检与复查。只有「running + 无 attention + 所有生命证据都过期」才算失联。
 * @param {ReturnType<typeof readAgentMeta>} meta
 * @param {{now:number, staleMs:number, legacyMaxAgeMs:number, skipInternal:boolean, mtimeMs?:number|null, lastEventMs?:number|null}} input
 */
export function decideAgentStale(meta, input) {
  if (!meta) return { stale: false, legacy: false, reason: "无法解析会话元数据", lastSignalAt: null };
  if (meta.archivedAt) return { stale: false, legacy: false, reason: "已归档", lastSignalAt: null };
  if (meta.lastStatus !== "running") {
    return { stale: false, legacy: false, reason: `lastStatus=${meta.lastStatus ?? "未知"}`, lastSignalAt: null };
  }
  if (meta.requiresAttention) {
    return {
      stale: false,
      legacy: false,
      reason: `等待用户处理（${meta.attentionReason ?? "attention"}），不是失联`,
      lastSignalAt: null,
    };
  }
  if (meta.internal && input.skipInternal) {
    return { stale: false, legacy: false, reason: "内部会话，跳过", lastSignalAt: null };
  }

  const parse = (value) => {
    const ts = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(ts) ? ts : null;
  };
  const signals = {
    updatedAt: parse(meta.updatedAt),
    lastActivityAt: parse(meta.lastActivityAt),
    fileMtime: Number.isFinite(input.mtimeMs) ? input.mtimeMs : null,
    lastEvent: Number.isFinite(input.lastEventMs) ? input.lastEventMs : null,
  };
  const times = Object.values(signals).filter((value) => typeof value === "number");
  if (!times.length) {
    return { stale: false, legacy: false, reason: "没有任何时间证据，不判死", lastSignalAt: null, signals };
  }
  const lastSignalAt = Math.max(...times);
  const idleMs = input.now - lastSignalAt;
  if (idleMs < input.staleMs) {
    return {
      stale: false,
      legacy: false,
      reason: `${Math.round(idleMs / 1000)}s 前还有生命证据`,
      lastSignalAt,
      idleMs,
      signals,
    };
  }
  if (idleMs > input.legacyMaxAgeMs) {
    return {
      stale: false,
      legacy: true,
      reason: `超过 ${Math.round(input.legacyMaxAgeMs / 3_600_000)}h 未更新，按历史遗留忽略`,
      lastSignalAt,
      idleMs,
      signals,
    };
  }
  return {
    stale: true,
    legacy: false,
    reason: `lastStatus=running，但已 ${Math.round(idleMs / 60_000)} 分钟没有任何生命证据`,
    lastSignalAt,
    idleMs,
    signals,
  };
}

async function reloadWithTimeout(reloadAgent, meta, timeoutMs = 20_000) {
  let timer;
  try {
    return await Promise.race([
      reloadAgent(meta),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`reload 超时（${timeoutMs / 1000}s）`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 巡检一次。默认只读 + 写事件/状态；dryRun=false 且 allowReload=true 且传了 reloadAgent 才真干预。
 * @returns {Promise<{stats:Record<string,number>, events:Array<{type:string,data:Record<string,unknown>}>, state:object}>}
 */
export async function runWatchdogScan(options) {
  const {
    root,
    agentsRoot = join(homedir(), ".paseo", "agents"),
    now = Date.now(),
    cfg = readWatchdogConfig(root),
    state = readWatchdogState(root),
    reloadAgent = null,
  } = options;

  const emitted = [];
  const stats = { files: 0, parsed: 0, running: 0, stale: 0, recovered: 0, legacy: 0, gone: 0, jobs: 0, reloaded: 0 };
  const push = (type, data) => {
    const event = emit(root, type, data);
    emitted.push({ type, data });
    return event;
  };

  // 1) job 租约顺带对账：长任务失联不能只等有人手动跑 job list
  if (cfg.reconcileJobs) {
    try {
      const changed = reconcileJobs(
        root,
        (type, data) => push(type, { ...data, source: "watchdog" }),
        now,
      );
      stats.jobs = changed.length;
    } catch (error) {
      console.log(`[watchdog] job 对账失败：${error?.message ?? error}`);
    }
  }

  // 2) 事件侧生命证据（最近窗口足够覆盖 10 分钟级判定）
  let eventTimes = new Map();
  try {
    eventTimes = buildAgentEventTimes(loadEventState(root).events);
  } catch (error) {
    console.log(`[watchdog] 读事件失败，只靠 json/mtime 判活：${error?.message ?? error}`);
  }

  // 3) 逐个 agent json 巡检
  const tracked = state.agents && typeof state.agents === "object" ? state.agents : {};
  const nextAgents = {};
  const seen = new Set();
  const reloadQueue = [];

  for (const file of walkJsonFiles(agentsRoot)) {
    stats.files++;
    let mtimeMs = null;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      // 文件刚被删/改名：忽略
    }
    const base = file.slice(file.lastIndexOf("\\") + 1);
    const fileId = base.endsWith(".json") ? base.slice(0, -5) : base;
    const isTracked = Boolean(tracked[fileId]);
    const fresh = Number.isFinite(mtimeMs) && now - mtimeMs < cfg.staleMs;

    // 未跟踪 + 刚写过 → 必活；未跟踪 + 太老 → 历史遗留，不解析
    if (!isTracked) {
      if (fresh) continue;
      if (Number.isFinite(mtimeMs) && now - mtimeMs > cfg.legacyMaxAgeMs) {
        stats.legacy++;
        continue;
      }
    } else if (fresh) {
      // 跟踪中且刚写过 → 已恢复，无需解析
      const prev = tracked[fileId];
      if (prev?.emittedAt) {
        push("watchdog.recovered", {
          agentId: fileId,
          provider: prev.provider ?? null,
          title: prev.title ?? null,
          how: "agent json 刚被写入",
        });
        stats.recovered++;
      }
      seen.add(fileId);
      continue;
    }

    const meta = readAgentMeta(file);
    if (!meta) continue;
    stats.parsed++;
    seen.add(meta.id);
    if (meta.lastStatus === "running") stats.running++;

    const decision = decideAgentStale(meta, {
      now,
      staleMs: cfg.staleMs,
      legacyMaxAgeMs: cfg.legacyMaxAgeMs,
      skipInternal: cfg.skipInternal,
      mtimeMs,
      lastEventMs: eventTimes.get(meta.id) ?? null,
    });
    const prev = tracked[meta.id];
    if (!decision.stale) {
      if (decision.legacy) stats.legacy++;
      if (prev?.emittedAt) {
        push("watchdog.recovered", {
          agentId: meta.id,
          provider: prev.provider ?? null,
          title: prev.title ?? null,
          how: decision.reason,
        });
        stats.recovered++;
      }
      continue;
    }

    stats.stale++;
    const entry = {
      firstSeenAt: prev?.firstSeenAt ?? new Date(now).toISOString(),
      scans: (prev?.scans ?? 0) + 1,
      lastSignalAt: decision.lastSignalAt ? new Date(decision.lastSignalAt).toISOString() : null,
      provider: meta.provider,
      title: meta.title,
      cwd: meta.cwd,
      workspaceId: meta.workspaceId,
      lastStatus: meta.lastStatus,
      lastUserMessageAt: meta.lastUserMessageAt,
      reason: decision.reason,
      emittedAt: prev?.emittedAt ?? null,
      reloadedAt: prev?.reloadedAt ?? null,
    };
    const dueForEmit =
      entry.scans >= cfg.confirmScans &&
      (!entry.emittedAt || now - Date.parse(entry.emittedAt) >= cfg.reEmitMs);
    if (dueForEmit) {
      entry.emittedAt = new Date(now).toISOString();
      push("watchdog.stale", {
        agentId: meta.id,
        provider: meta.provider,
        title: meta.title,
        cwd: meta.cwd,
        workspaceId: meta.workspaceId,
        dryRun: cfg.dryRun,
        staleForMs: decision.idleMs,
        scans: entry.scans,
        lastSignalAt: entry.lastSignalAt,
        lastUserMessageAt: meta.lastUserMessageAt,
        reason: decision.reason,
      });
      if (!cfg.dryRun && cfg.allowReload && typeof reloadAgent === "function" && !entry.reloadedAt) {
        entry.reloadedAt = new Date(now).toISOString();
        reloadQueue.push({ meta, entry });
      }
    }
    nextAgents[meta.id] = entry;
  }

  // 4) 跟踪中的会话文件消失 → 只清状态，记一条 gone
  for (const id of Object.keys(tracked)) {
    if (seen.has(id)) continue;
    push("watchdog.gone", { agentId: id, provider: tracked[id]?.provider ?? null });
    stats.gone++;
  }

  // 5) 活模式干预（默认关闭）：reload 会打断正在跑的 turn
  for (const { meta, entry } of reloadQueue) {
    if (!Number.isFinite(Date.parse(entry.reloadedAt ?? ""))) continue;
    push("watchdog.reload_requested", { agentId: meta.id, provider: meta.provider });
    console.log(`[watchdog] 尝试 reload 卡死会话 ${meta.id.slice(0, 8)}（${meta.provider ?? "?"}）`);
    try {
      await reloadWithTimeout(reloadAgent, meta);
      stats.reloaded++;
      push("watchdog.reloaded", { agentId: meta.id, provider: meta.provider });
      console.log(`[watchdog] reload 完成 ${meta.id.slice(0, 8)}`);
    } catch (error) {
      push("watchdog.reload_failed", {
        agentId: meta.id,
        provider: meta.provider,
        error: error?.message ?? String(error),
      });
      console.log(`[watchdog] reload 失败 ${meta.id.slice(0, 8)}：${error?.message ?? error}`);
    }
  }

  const lastScan = {
    at: new Date(now).toISOString(),
    stats,
    tracked: Object.keys(nextAgents).length,
  };
  const nextState = { version: 1, updatedAt: lastScan.at, agents: nextAgents, lastScan };
  writeWatchdogState(root, nextState);
  return { stats, events: emitted, state: nextState };
}

let timer = null;
let firstTimer = null;
let tickInFlight = false;
let tickCount = 0;

/**
 * 注册定时巡检（插件生命周期内有效）。首次 5s 后跑一次，便于 reload 后马上读日志验收。
 * @param {{root:string, getPaseo?:()=>unknown, agentsRoot?:string, log?:(message:string)=>void}} options
 */
export function initWatchdog(options) {
  const { root, getPaseo = () => null, agentsRoot, log = console.log } = options;
  const cfg = readWatchdogConfig(root);
  const state = readWatchdogState(root);
  log(
    `[watchdog] enabled=${cfg.enabled} dryRun=${cfg.dryRun} allowReload=${cfg.allowReload} interval=${cfg.intervalMs / 1000}s stale=${cfg.staleMs / 1000}s confirm=${cfg.confirmScans} 跟踪中=${Object.keys(state.agents).length}`,
  );
  if (!cfg.enabled) return;

  const tick = async () => {
    if (tickInFlight) return;
    tickInFlight = true;
    const startedAt = Date.now();
    try {
      const reloadAgent = async (meta) => {
        const paseo = getPaseo?.();
        if (!paseo?.agents?.ref) throw new Error("paseo 句柄尚未就绪（等任意 hook 触发后再试）");
        const handle = paseo.agents.ref(meta.id);
        if (typeof handle.reload !== "function") throw new Error("当前 SDK 的 agent handle 不支持 reload");
        await handle.reload();
        return handle;
      };
      const { stats } = await runWatchdogScan({ root, agentsRoot, cfg, reloadAgent });
      tickCount++;
      const changed =
        stats.stale > 0 || stats.recovered > 0 || stats.gone > 0 || stats.jobs > 0 || stats.reloaded > 0;
      // 前 3 次和有任何变化时打日志；其余静默，避免每分钟刷屏
      if (changed || tickCount <= 3) {
        log(
          `[watchdog] 扫描 files=${stats.files} parsed=${stats.parsed} running=${stats.running} stale=${stats.stale} recovered=${stats.recovered} gone=${stats.gone} jobs=${stats.jobs} 用时=${Date.now() - startedAt}ms`,
        );
      }
    } catch (error) {
      log(`[watchdog] 巡检异常：${error?.message ?? error}`);
    } finally {
      tickInFlight = false;
    }
  };

  const first = setTimeout(() => void tick(), 5_000);
  first.unref?.();
  timer = setInterval(() => void tick(), cfg.intervalMs);
  timer.unref?.();
  if (typeof timer === "object" && timer !== null) {
    // Node 里 setInterval 返回 Timeout；保留引用便于清理
    timer.__watchdogFirst = first;
  }
}

export function disposeWatchdog() {
  if (timer) {
    const first = timer.__watchdogFirst;
    if (first) clearTimeout(first);
    clearInterval(timer);
    timer = null;
  }
  tickInFlight = false;
  tickCount = 0;
}

/** UI/CLI 用：当前配置 + 最近一次扫描结果。 */
export function getWatchdogStatus(root) {
  const cfg = readWatchdogConfig(root);
  const state = readWatchdogState(root);
  return {
    enabled: cfg.enabled,
    dryRun: cfg.dryRun,
    allowReload: cfg.allowReload,
    intervalMs: cfg.intervalMs,
    staleMs: cfg.staleMs,
    confirmScans: cfg.confirmScans,
    tracked: Object.keys(state.agents).length,
    lastScan: state.lastScan ?? null,
    agents: state.agents ?? {},
  };
}
