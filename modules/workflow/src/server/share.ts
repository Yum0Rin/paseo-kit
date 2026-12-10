/**
 * 对话分享（对齐 Qoder 的 chat.sessionShare）：Qoder 不产出公开链接，
 * 只做「选条目 → 预览 → 保存到本地」的 JSON / Markdown / HTML 导出，本机照此实现，
 * 另加一键复制到剪贴板（面板里用宿主 copyText），不落任何云端。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { appendEvent, newId } from "./store";
import { agentDisplayNames } from "./names";

const SHARE_DIR = join(homedir(), ".paseo", "workflow", "share");

interface Row {
  role: string;
  type: string;
  text: string;
  ts?: string;
}

const SKIP_TYPES = new Set(["heartbeat", "ping", "usage_updated", "connection", "status", "attention"]);

/** 时间线条目形状跨 provider 不一致，这里做容忍式提取，认不出的整条截断保留 */
function toRows(payload: unknown): Row[] {
  const bag = payload as { items?: unknown[]; entries?: unknown[]; messages?: unknown[]; timeline?: unknown[] };
  const raw = bag?.items ?? bag?.entries ?? bag?.messages ?? bag?.timeline ?? [];
  const rows: Row[] = [];
  for (const value of Array.isArray(raw) ? raw : []) {
    if (!value || typeof value !== "object") continue;
    const o = value as Record<string, unknown>;
    const item = o.item && typeof o.item === "object" ? o.item as Record<string, unknown> : o;
    const type = String(item.type ?? item.kind ?? o.type ?? "item");
    if (SKIP_TYPES.has(type)) continue;
    const data = (item.data ?? item.payload ?? item.detail ?? o.data ?? {}) as Record<string, unknown>;
    const detail = data.detail && typeof data.detail === "object" ? data.detail as Record<string, unknown> : data;
    let text =
      (typeof item.text === "string" && item.text) ||
      (typeof data.text === "string" && data.text) ||
      (typeof detail.text === "string" && detail.text) ||
      (typeof item.content === "string" && item.content) ||
      (typeof data.content === "string" && data.content) ||
      (typeof item.message === "string" && item.message) ||
      (typeof data.message === "string" && data.message) ||
      (typeof data.command === "string" && `${type}: ${data.command}`) ||
      JSON.stringify(o).slice(0, 300);
    const role = String(item.role ?? data.role ?? o.role ?? (type.includes("user") ? "user" : type.includes("tool") ? "tool" : "assistant"));
    if (type.includes("tool")) {
      const toolName = String(detail.label ?? data.name ?? item.name ?? "");
      if (toolName && !text.startsWith(`${toolName}:`)) text = `${toolName}: ${text}`;
    }
    const ts = item.timestamp ?? item.createdAt ?? item.ts ?? o.timestamp ?? o.createdAt ?? o.ts;
    rows.push({ role, type, text, ts: typeof ts === "string" ? ts : undefined });
  }
  return rows;
}

function esc(s: string) {
  return s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const ROLE_LABEL: Record<string, string> = { user: "我", assistant: "助手", tool: "工具", system: "系统" };

function render(rows: Row[], meta: Record<string, string>, format: "md" | "html" | "json"): string {
  if (format === "json") return JSON.stringify({ ...meta, items: rows }, null, 2);
  const md = [
    `# ${meta.title}`,
    "",
    ...Object.entries(meta).filter(([k]) => k !== "title").map(([k, v]) => `- **${k}**：${v}`),
    "",
    "> 由 Paseo · workflow 插件导出（对齐 Qoder 桌面端「会话导出」），未上传任何地方。",
    "",
    ...rows.flatMap(r => [`## ${ROLE_LABEL[r.role] ?? r.role} · \`${r.type}\`${r.ts ? ` · ${r.ts}` : ""}`, "", r.text, ""]),
  ].join("\n");
  if (format === "md") return md;
  return `<!doctype html><meta charset="utf-8"><title>${esc(meta.title)}</title>
<style>body{font:15px/1.7 "Microsoft YaHei",system-ui;max-width:860px;margin:40px auto;padding:0 20px;color:#212529;background:#fbfaf7}
h1{font-size:22px}h2{font-size:14px;margin:22px 0 6px;color:#8a4b12;font-weight:600}
section{border-left:3px solid #d8dfe8;padding:2px 14px;margin:8px 0;background:#fff}
pre{white-space:pre-wrap;font-family:inherit;margin:0}meta-list{color:#5b6470;font-size:13px}</style>
<h1>${esc(meta.title)}</h1>
<div>${Object.entries(meta).filter(([k]) => k !== "title").map(([k, v]) => `${esc(k)}：${esc(v)}`).join(" · ")}</div>
${rows.map(r => `<section><h2>${esc(ROLE_LABEL[r.role] ?? r.role)} · ${esc(r.type)}</h2><pre>${esc(r.text)}</pre></section>`).join("\n")}`;
}

export async function exportSession(
  paseo: unknown,
  input: { agentId: string; format?: "md" | "html" | "json"; limit?: number; save?: boolean },
): Promise<{ ok: boolean; message: string; path?: string; text?: string; rows?: number }> {
  const format = input.format ?? "md";
  const handle = (paseo as { agents?: { ref?: (id: string) => { timeline?: { refetch?: (o: unknown) => Promise<unknown> }; current?: () => unknown } } })
    ?.agents?.ref?.(input.agentId);
  if (!handle?.timeline?.refetch) return { ok: false, message: "这个 Paseo 版本读不到时间线，没法导出" };
  let payload: unknown;
  try {
    payload = await handle.timeline.refetch({ direction: "tail", limit: input.limit ?? 200 });
  } catch (error) {
    return { ok: false, message: `读时间线失败：${(error as Error)?.message ?? error}` };
  }
  const rows = toRows(payload);
  if (!rows.length) return { ok: false, message: "时间线是空的（这个 provider 可能不回传历史），没东西可导" };
  const current = (handle.current?.() ?? {}) as Record<string, unknown>;
  const meta = {
    title: String(current.title ?? current.name ?? input.agentId),
    agentId: input.agentId,
    provider: String(current.provider ?? ""),
    状态: String(current.status ?? ""),
    条数: String(rows.length),
    导出时间: new Date().toISOString(),
  };
  const text = render(rows, meta, format);
  if (input.save === false) return { ok: true, message: `预览 ${rows.length} 条 / ${text.length} 字符（未落盘）`, text, rows: rows.length };
  mkdirSync(SHARE_DIR, { recursive: true });
  const alias = agentDisplayNames()[input.agentId] ?? "";
  const file = join(SHARE_DIR, `${(alias || input.agentId.slice(0, 8)).replace(/[^\w.-]/g, "_")}-${newId("s")}.${format}`);
  writeFileSync(file, text, "utf-8");
  appendEvent("session.exported", { agentId: input.agentId, format, bytes: Buffer.byteLength(text, "utf-8"), file }, alias || "user:share");
  return { ok: true, message: `已导出 ${rows.length} 条 → ${file}`, path: file, text, rows: rows.length };
}

export function shareDir() {
  return SHARE_DIR;
}

/**
 * 开机自检：拿真实会话跑一遍导出（只预览不落盘），把条数与首行样本打进日志。
 * 时间线形状跨 provider 不一致，光靠假数据自测验不出来，必须让真会话说话。
 */
export async function shareSelfTest(paseo: unknown): Promise<string> {
  try {
    const entries = await (paseo as { agents?: { list?: (o: unknown) => Promise<{ entries?: unknown[] }> } })
      ?.agents?.list?.({ limit: 20 });
    const list = Array.isArray(entries?.entries) ? (entries!.entries as Record<string, unknown>[]) : [];
    const target = list.find(e => e.status === "running") ?? list[0];
    if (!target) return "SKIP 自检「会话导出」→ 当前没有会话";
    const agentId = String(target.id ?? "");
    const result = await exportSession(paseo, { agentId, format: "md", limit: 50, save: false });
    const firstLine = (result.text ?? "").split("\n").find(l => l.startsWith("## ")) ?? "";
    return result.ok
      ? `OK 自检「会话导出」→ ${agentId.slice(0, 8)} 解析 ${result.rows} 条，首段 ${firstLine.slice(0, 40) || "（无角色行）"}`
      : `FAIL 自检「会话导出」→ ${result.message}`;
  } catch (error) {
    return `FAIL 自检「会话导出」→ ${(error as Error)?.message ?? error}`;
  }
}
