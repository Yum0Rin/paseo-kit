/**
 * provider 熔断 + 分层降级自检。全部在临时目录，不碰真实 ~/.paseo。
 * 跑法：node bin/_smoke-provider-health.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeTask } from "../shared/routing.mjs";
import {
  classifyFailure,
  healthGate,
  isOpen,
  recordFailure,
  recordSuccess,
  resetHealth,
  summarizeHealth,
  targetState,
} from "../server/provider-health.mjs";

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `（${detail}）` : ""}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `（${detail}）` : ""}`);
  }
}

// 1) 错误分档
{
  const cases = [
    ["429 Rate limit reached", "quota"],
    ["403 Forbidden: invalid api key", "auth"],
    ["model glm-x not found", "model"],
    ["fetch failed: timeout", "network"],
    ["something exploded", "other"],
  ];
  for (const [text, expect] of cases) {
    check(`分档「${text}」→ ${expect}`, classifyFailure(text) === expect, classifyFailure(text));
  }
}

const root = mkdtempSync(join(tmpdir(), "wf-health-"));
try {
  // 2) quota 阈值 2：第一次不开，第二次开
  {
    const first = recordFailure(root, "codebuddy-code", "hy4free", "429 rate limit");
    check("quota 第 1 次失败不熔断", first && !first.opened && first.failures === 1, JSON.stringify(first));
    check("未熔断时 isOpen=false", isOpen(root, "codebuddy-code", "hy4free") === false);
    const second = recordFailure(root, "codebuddy-code", "hy4free", "429 rate limit again");
    check("quota 第 2 次失败打开熔断", second && second.opened && second.failures === 2, JSON.stringify(second));
    check("打开后 isOpen=true", isOpen(root, "codebuddy-code", "hy4free") === true);
    const until = Date.parse(second.openUntil);
    check("quota 冷却约 10 分钟", Number.isFinite(until) && until > Date.now() + 9 * 60_000, second.openUntil);
  }

  // 3) 冷却结束 → half_open，可再试
  {
    const state = summarizeHealth(root)[0];
    const later = Date.parse(state.openUntil) + 1000;
    const effective = targetState(root, "codebuddy-code", "hy4free", later);
    check("过了 openUntil 变 half_open", effective.state === "half_open", effective.state);
    check("half_open 允许试（isOpen=false）", isOpen(root, "codebuddy-code", "hy4free", later) === false);
  }

  // 4) 成功一次即闭合
  {
    recordSuccess(root, "codebuddy-code", "hy4free");
    check("成功后熔断闭合", isOpen(root, "codebuddy-code", "hy4free") === false);
    const row = summarizeHealth(root).find((r) => r.target === "codebuddy-code/hy4free");
    check("成功后连续失败清零", row && row.consecutiveFailures === 0, JSON.stringify(row));
  }

  // 5) auth 一次就开
  {
    const result = recordFailure(root, "qwen-code", "qwen3.8-flash", "401 unauthorized");
    check("auth 第 1 次即熔断", result && result.opened && result.kind === "auth", JSON.stringify(result));
    check("auth 冷却约 30 分钟", Date.parse(result.openUntil) > Date.now() + 29 * 60_000);
  }

  // 6) routeTask 降级：选中的 T0 熔断 → 换下一个健康候选
  {
    const gate = { isOpen: (provider, model) => provider === "codebuddy-code" && model === "hy4free" };
    const routed = routeTask({ title: "修一个 bug" }, null, null, gate);
    check(
      "编码任务 hy4free 熔断 → 换 glm-4.7-flash",
      routed.provider === "glm" && routed.model === "glm-4.7-flash",
      `${routed.provider}/${routed.model}`,
    );
    check("降级原因写进 signals", routed.signals.some((s) => s.includes("熔断")), routed.signals.join(" | "));
  }
  {
    const gate = {
      isOpen: (provider, model) =>
        (provider === "codebuddy-code" && model === "hy4free") || (provider === "glm" && model === "glm-4.7-flash"),
    };
    const routed = routeTask({ title: "修一个 bug" }, null, null, gate);
    check(
      "前两个都熔断 → 换 qwen3.8-flash",
      routed.provider === "qwen-code" && routed.model === "qwen3.8-flash",
      `${routed.provider}/${routed.model}`,
    );
  }
  {
    const gate = { isOpen: () => true };
    const routed = routeTask({ title: "修一个 bug" }, null, null, gate);
    check(
      "全熔断 → 保留原选型 half-open 重试",
      routed.provider === "codebuddy-code" && routed.model === "hy4free",
      `${routed.provider}/${routed.model}`,
    );
    check("全熔断有提示", routed.signals.some((s) => s.includes("所有候选")), routed.signals.join(" | "));
  }

  // 7) healthGate 真实读盘
  {
    const gate = healthGate(root, Date.now());
    check("healthGate 读到 qwen 熔断", gate.isOpen("qwen-code", "qwen3.8-flash") === true);
    check("healthGate 对未知 target 返回 false", gate.isOpen("nope", "nope") === false);
  }

  // 8) 重置
  {
    const removed = resetHealth(root, "qwen-code");
    check("reset 指定 provider", removed.includes("qwen-code/qwen3.8-flash") && !isOpen(root, "qwen-code", "qwen3.8-flash"), removed.join(","));
    const all = resetHealth(root);
    check("reset 全部", all.length >= 1, all.join(","));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
