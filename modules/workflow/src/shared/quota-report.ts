import { z } from "zod";

export const quotaProviderSchema = z.enum(["codebuddy-code", "workbuddy"]);
export type QuotaProvider = z.infer<typeof quotaProviderSchema>;

export interface QuotaGroup {
  name: string;
  kind?: string;
  total: number;
  remain: number;
}

export type QuotaReport = {
  status: "available";
  planLabel: string;
  windows: { id: string; label: string; shortLabel: string; usedPct: number; remainingPct: number; summary: boolean; tone: "ok" | "warning" | "danger" }[];
  balances: { id: string; label: string; used: number | null; remaining: number; limit: number | null; unit: "credits"; tone: "ok" | "warning" | "danger" }[];
  details: { id: string; label: string; value: string }[];
} | {
  status: "unavailable";
  problem: { kind: "expired"; expiresAt: string } | { kind: "no_quota"; detail: string };
};

export const QUOTA_STALE_MS = 26 * 3600_000;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function stableGroupId(prefix: string, group: QuotaGroup): string {
  const raw = `${group.kind ?? "group"}:${group.name}`;
  return `${prefix}-${encodeURIComponent(raw).replace(/%/g, "_").toLowerCase()}`;
}

function isBase(provider: QuotaProvider, group: QuotaGroup): boolean {
  const key = `${group.name} ${group.kind ?? ""}`;
  return provider === "codebuddy-code"
    ? /plan_base|基础|base|免费|每日|daily|体验/i.test(key)
    : /plan base|base|每日|免费|basic/i.test(key);
}

function tone(usedPct: number): "ok" | "warning" | "danger" {
  if (usedPct >= 100) return "danger";
  if (usedPct >= 75) return "warning";
  return "ok";
}

export function buildQuotaReport(provider: QuotaProvider, cache: unknown, now = Date.now()): QuotaReport {
  if (!cache || typeof cache !== "object") {
    return { status: "unavailable", problem: { kind: "no_quota", detail: "还没有额度缓存；登录对应 provider 后再看" } };
  }
  const value = cache as Record<string, unknown>;
  const fetchedAt = value.fetchedAt;
  if (!finite(fetchedAt)) {
    return { status: "unavailable", problem: { kind: "no_quota", detail: "额度缓存缺少 fetchedAt，无法判断新鲜度" } };
  }
  if (now - fetchedAt >= QUOTA_STALE_MS || now < fetchedAt - 60_000) {
    return { status: "unavailable", problem: { kind: "expired", expiresAt: new Date(fetchedAt + QUOTA_STALE_MS).toISOString() } };
  }
  const data = provider === "workbuddy" && value.data && typeof value.data === "object" ? value.data as Record<string, unknown> : value;
  const rawGroups = Array.isArray(data.groups) ? data.groups : [];
  const groups: QuotaGroup[] = rawGroups.flatMap(raw => {
    if (!raw || typeof raw !== "object") return [];
    const group = raw as Record<string, unknown>;
    if (!finite(group.total) || !finite(group.remain) || group.total < 0 || group.remain < 0) return [];
    return [{ name: String(group.name ?? "额度"), kind: typeof group.kind === "string" ? group.kind : undefined, total: group.total, remain: group.remain }];
  });
  if (!groups.length) {
    return { status: "unavailable", problem: { kind: "no_quota", detail: "缓存里没有可用额度分组；不要把 total=0 的占位项当耗尽" } };
  }
  const baseGroups = groups.filter(group => isBase(provider, group) && group.total > 0);
  const windows = baseGroups.map((group, index) => {
    const usedPct = Math.min(100, Math.max(0, (1 - group.remain / group.total) * 100));
    return {
      id: stableGroupId("window", group),
      label: group.name,
      shortLabel: provider === "workbuddy" ? "每日" : "基础",
      usedPct: round(usedPct),
      remainingPct: round(100 - usedPct),
      summary: index === 0,
      tone: tone(usedPct),
    };
  });
  const balances = groups.map(group => {
    const usedPct = group.total > 0 ? Math.min(100, Math.max(0, (1 - group.remain / group.total) * 100)) : group.remain <= 0 ? 100 : 0;
    return {
      id: stableGroupId("balance", group),
      label: group.name,
      used: group.total > 0 ? round(Math.max(0, group.total - group.remain)) : null,
      remaining: round(group.remain),
      limit: group.total > 0 ? round(group.total) : null,
      unit: "credits" as const,
      tone: tone(usedPct),
    };
  });
  const planLabel = typeof data.plan === "string" && data.plan ? data.plan : provider === "codebuddy-code" ? "CodeBuddy 本机额度" : "WorkBuddy 本机额度";
  return {
    status: "available",
    planLabel,
    windows,
    balances,
    details: [{ id: "fetched-at", label: "额度缓存时间", value: new Date(fetchedAt).toLocaleString("zh-CN") }],
  };
}
