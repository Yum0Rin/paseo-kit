import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { buildQuotaReport, quotaProviderSchema } from "../shared/quota-report";

const CACHE = {
  "codebuddy-code": join(homedir(), ".paseo", "codebuddy-usage.json"),
  workbuddy: join(homedir(), ".paseo", "workbuddy-usage.json"),
};

function readCache(path: string): unknown {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : null;
  } catch {
    return null;
  }
}

export function localQuotaUsageSource(): UsageSourceRegistration {
  return {
    id: "workflow-local-quota",
    label: "本机 CodeBuddy / WorkBuddy 额度",
    input: z.object({ provider: quotaProviderSchema }),
    async discover(scope) {
      const providers = scope.kind === "session"
        ? scope.provider.startsWith("codebuddy") ? ["codebuddy-code"] as const : scope.provider.startsWith("workbuddy") ? ["workbuddy"] as const : []
        : ["codebuddy-code", "workbuddy"] as const;
      return providers.map(provider => ({
        key: provider,
        label: provider === "codebuddy-code" ? "CodeBuddy" : "WorkBuddy",
        harness: provider === "codebuddy-code" ? "codebuddy" : "workbuddy",
        input: { provider },
      }));
    },
    async fetch(input) {
      const parsed = z.object({ provider: quotaProviderSchema }).safeParse(input);
      if (!parsed.success) return { status: "unavailable", problem: { kind: "no_quota", detail: "额度来源参数无效" } };
      const provider = parsed.data.provider;
      return buildQuotaReport(provider, readCache(CACHE[provider]));
    },
  };
}
