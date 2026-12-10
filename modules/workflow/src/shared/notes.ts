/** 提示条纯逻辑（不含 UI，便于进程内自检） */
/**
 * 时间线提示条中文化（对齐 Qoder 的 ContextCompression 提示条与模式/模型切换行）：
 * 只改写「元信息类」条目（用量、压缩、模式、模型、思考档），不动 tool_call——
 * 原生工具卡带流式输出与审批按钮，换成插件卡会是倒退。
 * 纯函数与渲染分开，纯函数可直接在 bin/_smoke-notes.ts 里断言。
 */
import { z } from "zod";

export const noteCardSchema = z.object({
  icon: z.string(),
  text: z.string(),
  tone: z.enum(["info", "good", "warn", "bad"]).default("info"),
  meta: z.string().optional(),
});

export type Note = z.input<typeof noteCardSchema>;

export const NOTE_KIND = "wf-note";

function pct(used: number, max: number) {
  if (!max) return "";
  return `（${((used / max) * 100).toFixed(1)}%）`;
}

function k(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n);
}

/** Qoder 用满八成会亮警告，这里同阈值 */
const HIGH_WATER = 0.85;

export function noteForUsage(item: Record<string, unknown>): Note | null {
  const usage = (item.usage ?? {}) as Record<string, unknown>;
  const max = Number(usage.contextWindowMaxTokens ?? 0);
  const used = Number(usage.contextWindowUsedTokens ?? 0);
  const input = Number(usage.inputTokens ?? 0);
  const output = Number(usage.outputTokens ?? 0);
  const cost = Number(usage.totalCostUsd ?? 0);
  if (!max && !input && !output && !cost) return null;
  const ratio = max ? used / max : 0;
  const parts: string[] = [];
  if (max) parts.push(`上下文 ${k(used)}/${k(max)}${pct(used, max)}`);
  if (input || output) parts.push(`入 ${k(input)} · 出 ${k(output)}`);
  if (cost) parts.push(`$${cost.toFixed(4)}`);
  return {
    icon: "📊",
    text: parts.join(" · "),
    tone: ratio >= HIGH_WATER ? "bad" : ratio >= 0.7 ? "warn" : "info",
    meta: ratio >= HIGH_WATER ? "接近上限，建议压缩上下文或新开会话" : undefined,
  };
}

export function noteForCompaction(item: Record<string, unknown>): Note | null {
  const status = String(item.status ?? "");
  const pre = Number(item.preTokens ?? 0);
  if (status === "loading") return { icon: "🗜", text: "正在压缩上下文…", tone: "warn" };
  return {
    icon: "🗜",
    text: pre ? `已压缩上下文（压缩前 ${k(pre)} tokens）` : "已压缩上下文",
    tone: "good",
    meta: item.trigger === "auto" ? "自动触发" : undefined,
  };
}

export function noteForCompactionSummary(item: Record<string, unknown>): Note | null {
  if (item.type !== "assistant_message" || typeof item.text !== "string") return null;
  const text = item.text.trim();
  if (!text.startsWith("<conversation_history_summary>") || !text.endsWith("</conversation_history_summary>")) return null;
  return { icon: "🗜", text: "已压缩上下文", tone: "good", meta: "已收起压缩摘要，后续对话将基于摘要继续" };
}

export function noteForMode(item: Record<string, unknown>): Note | null {
  const mode = String(item.currentModeId ?? "");
  if (!mode) return null;
  const label: Record<string, string> = { plan: "计划模式（只读，先出方案）", default: "默认模式（每步问一次）", acceptEdits: "自动接受改文件", auto: "自动模式", dontAsk: "不再追问", bypassPermissions: "全部放行", fullAccess: "完全访问" };
  return { icon: "🔀", text: `切到 ${label[mode] ?? mode}`, tone: mode === "plan" ? "info" : "warn" };
}

export function noteForModel(item: Record<string, unknown>): Note | null {
  const info = (item.runtimeInfo ?? {}) as Record<string, unknown>;
  const model = String(info.modelId ?? info.model ?? info.displayName ?? "");
  if (!model) return null;
  return { icon: "🧠", text: `模型换成 ${model}`, tone: "info" };
}

export function noteForThinking(item: Record<string, unknown>): Note | null {
  const value = String(item.thinkingOptionId ?? "关闭");
  return { icon: "💭", text: `思考档：${value}`, tone: "info" };
}

