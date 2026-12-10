/**
 * provider/model 级熔断器（server-only）。
 *
 * 为什么需要：relay 一次会按顺序试 3 个候选、任务派发也会按 routeTask 选型，但之前没有任何
 * 「这个模型刚 429/鉴权失败」的记忆——坏候选会在每次接力/派发时被重新试一遍，白吃配额与时间。
 *
 * 判定粒度是 `provider/model`（例：`codebuddy-code/hy4free`），因为同一 provider 的不同模型
 * 额度与可用性不通用；展示时可按 provider 聚合。
 *
 * 错误分档（连续失败次数阈值 / 冷却时长）：
 *   auth    1 次 / 30 分钟  —— 鉴权失败不会自己好，先长时间隔离
 *   quota   2 次 / 10 分钟  —— 429、余额/额度耗尽
 *   model   2 次 / 15 分钟  —— 模型不存在/不可用
 *   network 3 次 / 5 分钟   —— 超时、连接失败
 *   other   3 次 / 5 分钟
 * 成功一次即清零并闭合；冷却结束后变 half_open（允许再试一次），再失败重新打开。
 */
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const STATE_FILE = "provider-health.json";

export const HEALTH_FILE = STATE_FILE;
export const HEALTH_THRESHOLDS = { auth: 1, quota: 2, model: 2, network: 3, other: 3 };
export const HEALTH_OPEN_MS = {
  auth: 30 * 60_000,
  quota: 10 * 60_000,
  model: 15 * 60_000,
  network: 5 * 60_000,
  other: 5 * 60_000,
};

const AUTH_RE = /401|403|unauthor|forbidden|invalid api key|鉴权|未授权|认证失败/i;
const QUOTA_RE = /429|quota|rate limit|insufficient|balance|exhausted|add funds|free tier|余额不足|额度|限流/i;
const MODEL_RE = /model[^\n]*(not found|unavailable|does not exist|not supported)|no such model|模型[^\n]*(不存在|不可用)|404/i;
const NETWORK_RE = /timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket hang up|connection|连接/i;

export function classifyFailure(message) {
  const text = String(message ?? "");
  if (AUTH_RE.test(text)) return "auth";
  if (QUOTA_RE.test(text)) return "quota";
  if (MODEL_RE.test(text)) return "model";
  if (NETWORK_RE.test(text)) return "network";
  return "other";
}

export function healthKey(provider, model) {
  return `${provider}/${model}`;
}

function statePath(root) {
  return join(root, STATE_FILE);
}

const cache = new Map();

export function readHealth(root, force = false) {
  const empty = { version: 1, updatedAt: null, targets: {} };
  try {
    const file = statePath(root);
    if (!existsSync(file)) return empty;
    const mtime = statSync(file).mtimeMs;
    const hit = cache.get(root);
    if (!force && hit && hit.mtime === mtime) return hit.state;
    const raw = JSON.parse(readFileSync(file, "utf8")) ?? {};
    const state = {
      version: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      targets: raw.targets && typeof raw.targets === "object" ? raw.targets : {},
    };
    cache.set(root, { mtime, state });
    return state;
  } catch {
    return empty;
  }
}

function writeHealth(root, state) {
  try {
    const file = statePath(root);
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
    cache.delete(root);
  } catch (error) {
    console.log(`[provider-health] 状态落盘失败：${error?.message ?? error}`);
  }
}

/** 有效状态：open 且已过 openUntil → half_open（可再试一次）。 */
export function targetState(root, provider, model, now = Date.now()) {
  const entry = readHealth(root).targets[healthKey(provider, model)];
  if (!entry) return { state: "closed", consecutiveFailures: 0 };
  if (entry.state === "open" && typeof entry.openUntil === "string" && Date.parse(entry.openUntil) <= now) {
    return { ...entry, state: "half_open" };
  }
  return entry;
}

export function isOpen(root, provider, model, now = Date.now()) {
  return targetState(root, provider, model, now).state === "open";
}

export function recordSuccess(root, provider, model) {
  if (!provider || !model) return;
  const state = readHealth(root, true);
  const key = healthKey(provider, model);
  const prev = state.targets[key] ?? {};
  const nowIso = new Date().toISOString();
  state.targets[key] = {
    ...prev,
    state: "closed",
    consecutiveFailures: 0,
    openedAt: null,
    openUntil: null,
    lastSuccessAt: nowIso,
    lastError: null,
    lastKind: null,
  };
  state.updatedAt = nowIso;
  writeHealth(root, state);
}

/** @param {string} error 错误文本；内部按 classifyFailure 分档。 */
export function recordFailure(root, provider, model, error) {
  if (!provider || !model) return null;
  const kind = classifyFailure(error);
  const state = readHealth(root, true);
  const key = healthKey(provider, model);
  const prev = state.targets[key] ?? {};
  const failures = Number(prev.consecutiveFailures ?? 0) + 1;
  const kinds = { ...(prev.failureKinds ?? {}) };
  kinds[kind] = Number(kinds[kind] ?? 0) + 1;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const alreadyOpen =
    prev.state === "open" && typeof prev.openUntil === "string" && Date.parse(prev.openUntil) > now;
  const threshold = HEALTH_THRESHOLDS[kind] ?? HEALTH_THRESHOLDS.other;
  const shouldOpen = alreadyOpen || failures >= threshold;
  const entry = {
    ...prev,
    consecutiveFailures: failures,
    failureKinds: kinds,
    lastFailureAt: nowIso,
    lastKind: kind,
    lastError: String(error ?? "").slice(0, 300),
  };
  if (shouldOpen) {
    entry.state = "open";
    if (!alreadyOpen) {
      entry.openedAt = nowIso;
      entry.openUntil = new Date(now + (HEALTH_OPEN_MS[kind] ?? HEALTH_OPEN_MS.other)).toISOString();
    }
  } else {
    entry.state = "closed";
  }
  state.targets[key] = entry;
  state.updatedAt = nowIso;
  writeHealth(root, state);
  return { kind, opened: shouldOpen, failures, openUntil: entry.openUntil ?? null };
}

/** 传给 routeTask 的健康门闸（纯对象，不把 fs 逻辑塞进 shared）。 */
export function healthGate(root, now = Date.now()) {
  const state = readHealth(root);
  return {
    isOpen(provider, model) {
      const entry = state.targets[healthKey(provider, model)];
      if (!entry || entry.state !== "open") return false;
      return !(typeof entry.openUntil === "string" && Date.parse(entry.openUntil) <= now);
    },
    note(provider, model) {
      const entry = state.targets[healthKey(provider, model)];
      if (!entry) return null;
      return `${entry.state}${entry.lastKind ? `/${entry.lastKind}` : ""}${entry.openUntil ? ` 至 ${entry.openUntil}` : ""}`;
    },
  };
}

/** CLI/UI：按 target 汇总当前有效状态。 */
export function summarizeHealth(root, now = Date.now()) {
  const state = readHealth(root, true);
  return Object.entries(state.targets)
    .map(([target, entry]) => {
      const effective =
        entry.state === "open" && typeof entry.openUntil === "string" && Date.parse(entry.openUntil) <= now
          ? "half_open"
          : entry.state ?? "closed";
      return {
        target,
        state: effective,
        consecutiveFailures: Number(entry.consecutiveFailures ?? 0),
        failureKinds: entry.failureKinds ?? {},
        openUntil: entry.openUntil ?? null,
        lastKind: entry.lastKind ?? null,
        lastError: entry.lastError ?? null,
        lastSuccessAt: entry.lastSuccessAt ?? null,
        lastFailureAt: entry.lastFailureAt ?? null,
      };
    })
    .sort((a, b) => a.target.localeCompare(b.target));
}

/** CLI：清空熔断（filter 为 target 或 provider；不传清全部）。 */
export function resetHealth(root, filter) {
  const state = readHealth(root, true);
  const removed = [];
  for (const key of Object.keys(state.targets)) {
    if (!filter || key === filter || key.startsWith(`${filter}/`)) {
      delete state.targets[key];
      removed.push(key);
    }
  }
  state.updatedAt = new Date().toISOString();
  writeHealth(root, state);
  return removed;
}
