// 任务自动选型：纯规则真源（无 IO，可进插件 shared bundle）。
// 余额列表由调用方传入：插件从 server/balance.mjs 读，CLI 从同一份读。
// 规则来自 ~/.ai-rules/dispatch.md：T0 免费默认，按关键词分派，
// 只有明确需要长上下文/强推理/多模态才升 T1；不自动上 T2/T3。

// 与 relay.ts 的候选模式一致：各家 ACP 权限模式名不通用。
export const MODE_BY_PROVIDER = {
  glm: "bypass_permissions",
  "codebuddy-code": "fullAccess",
  "qwen-code": "yolo",
  kimi: "yolo",
};

/** 关键词规则表：从上到下命中即停。tier=T1 的候选需过余额校验（availableT1 为 Set 或 null）。 */
const RULES = [
  { test: /(批量|改名|转格式|格式化|导出|爬取|抓取|整理文件|批量整理|统计|机械|遍历|重命名|迁移文件)/i,
    pick: { provider: "glm", model: "glm-4.7-flash", tier: "T0" },
    why: "机械/批量活，T0 固定免费无限跑" },
  { test: /(长上下文|整库|全仓库|整个项目|精读|长文档|大文件|代码库|仓库级|几百个文件)/i,
    pick: { provider: "qwen-code", model: "kimi-k3.1-pro", tier: "T1" },
    why: "需要仓库级长上下文，升 T1 用 kimi-k3.1-pro" },
  { test: /(架构|方案|设计|疑难|复杂重构|深度调研|技术选型|审视|优化建议)/i,
    pick: { provider: "qwen-code", model: "qwen3.8-max", tier: "T1" },
    why: "强推理/方案设计，升 T1 用 qwen3.8-max" },
  { test: /(图片|截图|视觉|多模态|看图|识图|OCR|视频)/i,
    pick: { provider: "qwen-code", model: "qwen3.8-flash", tier: "T1" },
    why: "多模态需求，升 T1 用 qwen3.8-flash" },
  { test: /(中文|文档|总结|摘要|纪要|笔记|写作|翻译|润色|结构化|报告)/i,
    pick: { provider: "glm", model: "glm-4.7-flash", tier: "T0" },
    why: "中文写作/摘要，T0 用 glm-4.7-flash" },
  { test: /(代码|bug|修复|重构|函数|接口|编译|调试|报错|测试|脚本|工具|实现|开发|CLI|插件)/i,
    pick: { provider: "codebuddy-code", model: "hy4free", tier: "T0" },
    why: "编码/工具调用，T0 用 hy4free" },
];

const FALLBACK = { provider: "codebuddy-code", model: "hy4free", tier: "T0" };

/**
 * 熔断降级链：T0 固定免费 → T1 免费额度池 → T2 低倍率（与 relay.json 静态候选同源）。
 * 只有「最终选中的 target 正在熔断冷却」时才沿这条链换，不改变正常选型。
 */
const HEALTH_FALLBACK_CHAIN = [
  { provider: "codebuddy-code", model: "hy4free", tier: "T0" },
  { provider: "glm", model: "glm-4.7-flash", tier: "T0" },
  { provider: "qwen-code", model: "qwen3.8-flash", tier: "T1" },
  { provider: "codebuddy-code", model: "deepseek-v4.1-flash", tier: "T2" },
];

/**
 * 按任务目标自动选 provider/model。
 * @param {{title?: string, goal?: string}} input
 * @param {Set<string>|null} availableT1 调用方传入的 T1 可用模型集合；null = 快照不可用
 * @param {{codebuddy?: boolean|null, workbuddy?: boolean|null, config?: object}|null} quota 调用方传入的额度状态（免费额度是否耗尽 + 低倍率映射表）
 * @param {{isOpen(provider:string, model:string): boolean, note?(provider:string, model:string): string|null}|null} health 熔断门闸（由 server/provider-health.mjs 构造，纯对象）
 * @returns {{provider: string, model: string, tier: string, mode: string, reason: string, signals: string[], balanceStale: boolean}}
 */
export function routeTask(input = {}, availableT1 = null, quota = null, health = null) {
  const text = `${input.title ?? ""} ${input.goal ?? ""}`;
  const signals = [];
  let chosen = null;
  for (const rule of RULES) {
    if (rule.test.test(text)) {
      chosen = { ...rule.pick, why: rule.why };
      signals.push(rule.why);
      break;
    }
  }
  if (!chosen) {
    chosen = { ...FALLBACK, why: "通用任务，T0 默认 hy4free" };
    signals.push(chosen.why);
  }

  let balanceStale = false;
  if (chosen.tier === "T1") {
    if (availableT1 === null) {
      balanceStale = true;
      signals.push("余额快照读取失败，按最后已知配置选型");
    } else if (!availableT1.has(chosen.model)) {
      // T1 候选余额不足 → 降回 T0 默认，不层层试（dispatch.md 升档规则）
      const degraded = { ...FALLBACK, tier: "T0" };
      signals.push(`${chosen.model} 余额不足（快照），降回 T0 ${degraded.model}`);
      chosen = { ...degraded, why: signals[signals.length - 1] };
    } else {
      signals.push(`${chosen.model} 余额快照显示充足`);
    }
  }

  // 额度感知（判定由调用方注入 quota，这里只做纯映射，不读文件）：
  //   选中免费模型且该家免费耗尽 → 若配了 nextProvider 且它还有余额，切过去用它的免费模型；
  //   否则用本家低倍率付费模型兜底；额度未知则保持原选型不误判。
  if (quota && quota.config) {
    const key = chosen.provider === "codebuddy-code" ? "codebuddy" : chosen.provider === "workbuddy" ? "workbuddy" : null;
    const configKey = chosen.provider; // routing.json 用 provider id 做 key（codebuddy-code / workbuddy）
    const exhausted = key ? quota[key] : null;
    const rule = quota.config[configKey] ?? (key ? quota.config[key] : null);
    const isFreeModel = rule?.freeModels?.some((m) => String(m).toLowerCase() === chosen.model.toLowerCase());
    if (exhausted === true && isFreeModel) {
      const next = rule?.nextProvider;
      // 跨 provider 切换：codebuddy 免费耗尽 → workbuddy（还有任意 credits 就走它的免费模型）
      let switched = false;
      if (next && next !== chosen.provider && quota.config[next]) {
        const nextRule = quota.config[next];
        const nextHasAny = next === "workbuddy" ? quota.workbuddyHasAny : null;
        const nextFree = nextRule.freeModels?.[0];
        if (nextFree && nextHasAny === true) {
          signals.push(`${chosen.provider} 免费额度耗尽 → 切 ${next}/${nextFree}（还有余额）`);
          chosen = {
            provider: next,
            model: nextFree,
            tier: "T0",
            why: `${next} 仍有 credits，接手（${chosen.provider} 免费额度耗尽）`,
          };
          switched = true;
        } else if (nextHasAny === false) {
          signals.push(`${chosen.provider} 免费耗尽，但 ${next} 也无余额 → 走本家低倍率`);
        } else {
          signals.push(`${chosen.provider} 免费耗尽，${next} 余额未知 → 保守走本家低倍率`);
        }
      }
      // 没切成（无 nextProvider / 下一家没钱或未知）→ 本家低倍率兜底
      if (!switched && rule?.fallback) {
        signals.push(`${chosen.provider} 每日免费额度已耗尽 → 换低倍率 ${rule.fallback.model}`);
        chosen = {
          provider: rule.fallback.provider,
          model: rule.fallback.model,
          tier: rule.fallback.tier ?? "T2",
          why: `${rule.fallback.note ?? "低倍率模型"}（免费额度耗尽）`,
        };
      }
    } else if (exhausted === null && isFreeModel) {
      signals.push(`${chosen.provider} 额度状态未知（缓存过期/读不到），暂不降倍率`);
    }
  }

  // 熔断感知：最终选中的 target 若在冷却中，沿降级链换一个健康的；全在冷却就保留原选型
  // （provider-health 会把过了 openUntil 的 target 视作 half_open，允许再试一次）。
  if (health && typeof health.isOpen === "function" && health.isOpen(chosen.provider, chosen.model)) {
    const original = chosen;
    let picked = null;
    for (const candidate of HEALTH_FALLBACK_CHAIN) {
      if (candidate.provider === original.provider && candidate.model === original.model) continue;
      if (!health.isOpen(candidate.provider, candidate.model)) {
        picked = candidate;
        break;
      }
    }
    if (picked) {
      signals.push(`${original.provider}/${original.model} 熔断冷却中 → 换 ${picked.provider}/${picked.model}`);
      chosen = { ...picked, why: signals[signals.length - 1] };
    } else {
      signals.push("所有候选都在熔断冷却中，按原选型 half-open 重试");
    }
  }

  return {
    provider: chosen.provider,
    model: chosen.model,
    tier: chosen.tier,
    mode: MODE_BY_PROVIDER[chosen.provider] ?? "fullAccess",
    reason: chosen.why,
    signals,
    balanceStale,
  };
}
