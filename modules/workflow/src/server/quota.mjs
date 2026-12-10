// server-only：读 codebuddy / workbuddy 的额度缓存，判定"每日免费额度是否耗尽"。
// 不放 shared/（插件 shared bundle 禁止 node:fs）。插件与 CLI 都从这份读，作为依赖注入 routeTask。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CB_CACHE = join(homedir(), ".paseo", "codebuddy-usage.json");
const WB_CACHE = join(homedir(), ".paseo", "workbuddy-usage.json");
export const ROUTING_CONFIG = join(homedir(), ".paseo", "workflow", "routing.json");
const STALE_MS = 26 * 3600_000; // 超过 26h 的缓存当未知，不据此误判

/** 默认映射：免费模型耗尽后的降级链 + 同家低倍率付费模型。倍率来自 ~/.ai-rules/dispatch.md。 */
export const DEFAULT_QUOTA_FALLBACK = {
  "codebuddy-code": {
    freeModels: ["hy4free", "hy3"],
    // codebuddy 免费耗尽 → 优先切 workbuddy（workbuddy 还有任意 credits 就走它的免费模型）
    nextProvider: "workbuddy",
    fallback: { provider: "codebuddy-code", model: "deepseek-v4.1-flash", tier: "T2", note: "0.11 倍率，代码类性价比" },
  },
  workbuddy: {
    freeModels: ["minimax", "codebuddy"],
    // workbuddy 彻底没钱（总 credits<=0）→ 用低倍率模型兜底
    nextProvider: null,
    fallback: { provider: "workbuddy", model: "minimax", tier: "T2", note: "workbuddy credits 低倍率" },
  },
};

function readJson(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function fresh(ts) {
  return typeof ts === "number" && Date.now() - ts < STALE_MS;
}

/**
 * 返回 { codebuddy: boolean|null, workbuddy: boolean|null, detail, config }
 * true=免费额度耗尽，false=还有，null=未知（读不到/过期，不据此切换）。
 */
export function readQuotaState() {
  const detail = {};
  // codebuddy：免费额度 = 套餐基础积分（kind=plan_base / name 含基础|base），total>0 才算有效分组。
  // 注意"套餐赠送积分"(plan_bonus) 往往 total=0 是占位，不能当免费额度判，否则会误判耗尽。
  const cb = readJson(CB_CACHE);
  let codebuddy = null;
  if (cb && fresh(cb.fetchedAt) && Array.isArray(cb.groups)) {
    const baseGroups = cb.groups.filter((g) => {
      const key = `${g.name ?? ""} ${g.kind ?? ""}`;
      const isBase = /plan_base|基础|base|免费|free|每日|daily|体验/i.test(key);
      return isBase && Number(g.total ?? 0) > 0; // total=0 的占位分组排除
    });
    if (baseGroups.length) {
      codebuddy = baseGroups.every((g) => Number(g.remain ?? 0) <= 0);
      detail.codebuddy = baseGroups.map((g) => `${g.name}:${g.remain}/${g.total}`).join(", ");
    } else if (typeof cb.totalCredits === "number") {
      codebuddy = cb.totalCredits <= 0;
      detail.codebuddy = `totalCredits=${cb.totalCredits}（无基础分组，按总量判）`;
    }
  } else if (cb) {
    detail.codebuddy = "缓存过期，按未知处理";
  }

  // workbuddy：Plan Base Credits（每日免费）remain<=0 即免费耗尽；
  // 另算 totalRemain（含 Platform Reward），供 codebuddy 跨 provider 切换时判"还能不能用"。
  const wb = readJson(WB_CACHE);
  let workbuddy = null;
  let workbuddyHasAny = null;
  if (wb && fresh(wb.fetchedAt) && Array.isArray(wb.data?.groups)) {
    const base = wb.data.groups.find((g) => /base|plan base|每日|免费|basic/i.test(String(g.name ?? "")));
    if (base) {
      workbuddy = Number(base.remain ?? 0) <= 0;
      detail.workbuddy = `${base.name}:${base.remain}/${base.total}`;
    } else {
      detail.workbuddy = "无 Plan Base 分组，按未知处理";
    }
    const totalRemain = wb.data.groups.reduce((sum, g) => sum + Number(g.remain ?? 0), 0);
    workbuddyHasAny = totalRemain > 0;
    detail.workbuddyTotal = String(totalRemain);
  } else if (wb) {
    detail.workbuddy = "缓存过期，按未知处理";
  }

  const stored = readJson(ROUTING_CONFIG);
  // 深合并：允许用户只改部分字段，缺省仍从 DEFAULT 取（含 nextProvider 等新字段）
  const config = {
    "codebuddy-code": { ...DEFAULT_QUOTA_FALLBACK["codebuddy-code"], ...(stored?.quotaFallback?.["codebuddy-code"] ?? {}) },
    workbuddy: { ...DEFAULT_QUOTA_FALLBACK.workbuddy, ...(stored?.quotaFallback?.workbuddy ?? {}) },
  };
  return { codebuddy, workbuddy, workbuddyHasAny, detail, config };
}

/** 确保 routing.json 存在（可配置映射表），返回当前内容。 */
export function ensureRoutingConfig() {
  const existing = readJson(ROUTING_CONFIG);
  if (existing) return existing;
  const initial = {
    quotaFallback: DEFAULT_QUOTA_FALLBACK,
    note: "免费额度耗尽后的低倍率模型映射；改完即时生效（routeTask 每次热读）。倍率见 ~/.ai-rules/dispatch.md",
  };
  try {
    writeFileSync(ROUTING_CONFIG, `${JSON.stringify(initial, null, 2)}\n`, "utf8");
  } catch {
    // 写不进不影响默认值
  }
  return initial;
}
