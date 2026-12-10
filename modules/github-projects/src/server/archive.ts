/**
 * 项目档案：把散落在 README / CHANGELOG / AGENTS.md / 会话历史 / 代码结构里的信息，
 * 聚合成一页可决策的「这项目能干什么 / 优缺点 / 优化规划 / 迭代记录」。
 *
 * 真源与边界：
 * - 概览/优缺点/迭代：本地文件（README.md / CHANGELOG.md / AGENTS.md），不联网、不猜。
 * - 架构：目录树 + 依赖清单文件（package.json / requirements.txt / pyproject.toml / Cargo.toml / go.mod）。
 * - agent 联动：① codebuddy 系 jsonl 的 function_call；② qoder jsonl 的 assistant.tool_use；
 *   ③ 其余 provider（opencode/glm/workbuddy/copilot/qwen-code/dsh）走 Paseo timeline API（apiSessionsFor）。
 *   标题优先取会话自带标题，取不到用 Paseo agent json 的 title，再退化为首条用户消息。
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, basename, relative } from "node:path";
import { homedir } from "node:os";

export interface ChangeEntry { version: string; date: string; sections: Array<{ title: string; items: string[] }> }
export interface AgentSession { id: string; date: string; title: string; provider: string; calls: number; files: string[]; covered: boolean }
export interface Archive {
  cwd: string;
  name: string;
  oneLiner: string;
  repo: string;
  overview: string;
  pros: string[];
  cons: string[];
  planning: string[];
  changes: ChangeEntry[];
  sessions: AgentSession[];
  architecture: { tree: string[]; deps: Array<{ file: string; content: string }> };
  sources: string[];
  warnings: string[];
}

const HOME = homedir();
const SKIP = new Set(["node_modules", ".git", "__pycache__", "dist", "build", ".cache", ".venv", "venv", "AppData"]);

function readIf(path: string): string {
  if (!existsSync(path)) return "";
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

function findFile(root: string, names: string[]): string {
  for (const n of names) {
    const p = join(root, n);
    if (existsSync(p)) return p;
  }
  return "";
}

/** 从 README 提取「功能 / 已知限制」等章节的条目 */
function sectionsOf(md: string, wanted: string[]): string[] {
  const lines = md.split(/\r?\n/); // 兼容 Windows CRLF，否则行尾 \r 会让表格/列表正则失效
  const out: string[] = [];
  let inSection = false;
  for (const line of lines) {
    const h = line.match(/^#{1,4}\s+(.+?)\s*$/);
    if (h) {
      const title = h[1].replace(/\[|\]\([^)]*\)/g, "").trim();
      inSection = wanted.some((w) => title.includes(w));
      continue;
    }
    if (inSection) {
      let text = "";
      const bullet = line.match(/^\s*[-*]\s+(.+)$/);
      const table = line.match(/^\|(.+)\|$/);
      if (bullet) text = bullet[1].trim();
      else if (table && !/^[\s|:-]+$/.test(line)) text = table[1].split("|").map(s => s.trim().replace(/\*\*/g, "")).filter(Boolean).join(" — ");
      if (text.length > 4) out.push(text.slice(0, 200));
    }
    if (inSection && out.length > 30) break;
  }
  return out;
}

/** 从 CHANGELOG 提取版本 + 小节（新增/修复/变更/已知取舍） */
function parseChangelog(md: string): ChangeEntry[] {
  const entries: ChangeEntry[] = [];
  let cur: ChangeEntry | null = null;
  let section: { title: string; items: string[] } | null = null;
  for (const line of md.split(/\r?\n/)) {
    let m = line.match(/^##\s+\[?([^\]]\S+?)\]?\s*[-—–]\s*(\d{4}-\d{2}-\d{2})/);
    if (m) {
      cur = { version: m[1], date: m[2], sections: [] };
      entries.push(cur);
      section = null;
      continue;
    }
    m = line.match(/^#{3,4}\s+(.+?)\s*$/);
    if (m && cur) {
      section = { title: m[1].trim(), items: [] };
      cur.sections.push(section);
      continue;
    }
    if (section && /^\s*[-*]\s+/.test(line)) {
      const text = line.replace(/^\s*[-*]\s+/, "").replace(/\*\*/g, "").trim();
      if (text.length > 4) section.items.push(text.slice(0, 240));
    }
    if (entries.length > 40) break;
  }
  return entries;
}

/** 架构：两级目录树 + 依赖清单 */
function buildArchitecture(cwd: string): Archive["architecture"] {
  const tree: string[] = [];
  const top = readdirSync(cwd, { withFileTypes: true }).filter(e => !SKIP.has(e.name) && !e.name.startsWith("."));
  for (const e of top.slice(0, 60)) {
    if (e.isDirectory()) {
      let children: string[] = [];
      try { children = readdirSync(join(cwd, e.name)).filter(x => !SKIP.has(x) && !x.startsWith(".")).slice(0, 12); } catch {}
      tree.push(`${e.name}/ (${children.join(", ")})`);
    } else tree.push(e.name);
  }
  const depNames = ["package.json", "requirements.txt", "pyproject.toml", "Cargo.toml", "go.mod", "setup.py"];
  const deps = depNames.map((f) => ({ file: f, content: readIf(join(cwd, f)).slice(0, 2000) })).filter(d => d.content);
  return { tree, deps };
}

/** Paseo agent json：按 cwd 关联会话标题 */
function titleByCwd(cwd: string): Map<string, string> {
  const map = new Map<string, string>();
  const root = join(HOME, ".paseo", "agents");
  if (!existsSync(root)) return map;
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const f of readdirSync(join(root, d.name))) {
        if (!f.endsWith(".json")) continue;
        try {
          const m = JSON.parse(readFileSync(join(root, d.name, f), "utf8"));
          const acwd = String(m.cwd ?? "").replace(/\\/g, "/").toLowerCase();
          if (acwd === cwd.replace(/\\/g, "/").toLowerCase() && m.title) {
            map.set(basename(f, ".json").slice(0, 8), String(m.title));
          }
        } catch {}
      }
    }
  } catch {}
  return map;
}

/**
 * 会话 jsonl → 会话 + 涉及文件。多 provider 适配器：
 * - codebuddy / codebuddy-cn2：顶层 `function_call`，参数在 `arguments`（JSON 字符串）
 * - qoder：`assistant.message.content[]` 的 `tool_use`，参数在 `input`（对象）
 * 其他 provider（opencode/glm/workbuddy/copilot/qwen-code/dsh）没有本地 jsonl，走 API 回退（见 archiveApi）。
 */
interface ParsedSession { id: string; date: string; title: string; provider: string; calls: number; files: string[]; firstUser?: string }

function parseJsonlDir(dir: string, provider: string, cwd: string, mode: "codebuddy" | "qoder"): ParsedSession[] {
  const norm = cwd.replace(/\\/g, "/").toLowerCase();
  const out: ParsedSession[] = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith(".jsonl"))) {
    let firstTs = 0, calls = 0, title = "", firstUser = "";
    const files = new Set<string>();
    for (const l of readFileSync(join(dir, f), "utf8").split(/\r?\n/)) {
      let d: any;
      try { d = JSON.parse(l); } catch { continue; }
      if (mode === "codebuddy") {
        if (d.type === "ai-title") title = title || String(d.aiTitle ?? d.title ?? d.name ?? "");
        if (d.type === "user" && !firstUser) {
          const c = Array.isArray(d.content) ? d.content : [];
          const raw = c.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join(" ").trim();
          if (raw && !/^(?:<|\[SYSTEM|chat-history-summary|conversation_summary)/i.test(raw)) firstUser = raw.slice(0, 60);
        }
        if (d.type !== "function_call") continue;
        calls++;
        if (!firstTs && d.timestamp) firstTs = d.timestamp;
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(String(d.arguments ?? "{}")); } catch {}
        collectFiles(args, files, norm, cwd);
      } else {
        if (d.type === "user" && !firstUser) {
          const c = Array.isArray(d.message?.content) ? d.message.content : (Array.isArray(d.content) ? d.content : []);
          const raw = c.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join(" ").trim();
          if (raw && !/^(?:<|\[SYSTEM|chat-history-summary|conversation_summary)/i.test(raw)) firstUser = raw.slice(0, 60);
        }
        if (d.type !== "assistant") continue;
        const content = Array.isArray(d.message?.content) ? d.message.content : [];
        for (const x of content) {
          if (x?.type !== "tool_use") continue;
          calls++;
          if (!firstTs && d.timestamp) firstTs = Date.parse(d.timestamp) || 0;
          collectFiles(x.input ?? {}, files, norm, cwd);
        }
      }
    }
    if (calls === 0) continue;
    out.push({
      id: basename(f, ".jsonl").slice(0, 8),
      date: new Date(firstTs || 0).toISOString().slice(0, 10),
      title: title || firstUser || "(无标题)", provider, calls,
      files: [...files].slice(0, 30),
    });
  }
  return out;
}

function collectFiles(args: Record<string, unknown>, files: Set<string>, norm: string, cwd: string): void {
  const add = (v: string) => {
    const clean = v.replace(/\\/g, "/");
    const rel = clean.toLowerCase().includes(norm)
      ? relative(cwd, clean).replace(/\\/g, "/")
      : clean.split("/").slice(-2).join("/");
    if (rel && rel !== "." && !rel.startsWith("..")) files.add(rel.slice(0, 120));
  };
  for (const k of ["file_path", "path", "target_file", "filePath", "notebook_path"]) {
    const v = args[k];
    if (typeof v === "string" && (v.includes("/") || v.includes("\\"))) add(v);
  }
  // Bash 命令里出现的路径也抓一下，只取常见源码后缀
  const cmd = typeof args.command === "string" ? args.command : "";
  if (cmd) {
    for (const m of cmd.matchAll(/[\w./\\-]+\.(?:py|ts|tsx|js|jsx|md|json|toml|yaml|yml|sh|ps1|java|go|rs|c|cpp|h)\b/gi)) add(m[0]);
  }
}

function agentSessions(cwd: string): AgentSession[] {
  const norm = cwd.replace(/\\/g, "/").toLowerCase();
  const cbSlug = "c-" + norm.replace(/^c:\//, "").replace(/[:/]/g, "-").replace(/-+/g, "-");
  const qdSlug = "C--" + cwd.replace(/\\/g, "/").replace(/^C:\//i, "").replace(/[:/]/g, "-").replace(/-+/g, "-");
  const dirs: Array<{ dir: string; provider: string; mode: "codebuddy" | "qoder" }> = [
    { dir: join(HOME, ".codebuddy", "projects", cbSlug), provider: "codebuddy", mode: "codebuddy" },
    { dir: join(HOME, ".codebuddy-cn2", "projects", cbSlug), provider: "codebuddy-cn2", mode: "codebuddy" },
    { dir: join(HOME, ".qoder", "projects", qdSlug), provider: "qoder", mode: "qoder" },
  ].filter(x => existsSync(x.dir)) as typeof dirs;
  const titles = titleByCwd(cwd);
  const out: AgentSession[] = [];
  for (const x of dirs) {
    for (const s of parseJsonlDir(x.dir, x.provider, cwd, x.mode)) {
      out.push({ ...s, title: s.title.startsWith("(无标题)") ? (titles.get(s.id) ?? s.title) : s.title, covered: true });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 其他 provider 的会话走 Paseo timeline API（它们没有本地 jsonl）。
 * 从 ~/.paseo/agents 按 cwd 找 agent，排除已有本地解析的 provider，调 timeline.refetch 提取工具调用里的文件。
 * 只读、最多 8 个 agent、每个 limit 120，避免卡顿。
 */
export async function apiSessionsFor(paseo: unknown, cwd: string): Promise<AgentSession[]> {
  const norm = cwd.replace(/\\/g, "/").toLowerCase();
  const localProviders = new Set(["codebuddy", "codebuddy-cn2", "qoder"]);
  const root = join(HOME, ".paseo", "agents");
  const agents: Array<{ id: string; provider: string; title: string; createdAt: string }> = [];
  if (existsSync(root)) {
    try {
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        for (const f of readdirSync(join(root, d.name))) {
          if (!f.endsWith(".json")) continue;
          try {
            const m = JSON.parse(readFileSync(join(root, d.name, f), "utf8"));
            const acwd = String(m.cwd ?? "").replace(/\\/g, "/").toLowerCase();
            const provider = String(m.provider ?? "");
            if (acwd !== norm || localProviders.has(provider)) continue;
            agents.push({ id: String(m.id ?? basename(f, ".json")), provider, title: String(m.title ?? ""), createdAt: String(m.createdAt ?? m.updatedAt ?? "") });
          } catch {}
        }
      }
    } catch {}
  }
  agents.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const out: AgentSession[] = [];
  const api = paseo as { agents?: {
    ref?: (id: string) => { timeline?: { refetch?: (o: unknown) => Promise<unknown> } };
  } };
  for (const agent of agents.slice(0, 8)) {
    const handle = api?.agents?.ref?.(agent.id);
    if (!handle?.timeline?.refetch) continue;
    let payload: unknown;
    try {
      payload = await handle.timeline.refetch({ direction: "tail", limit: 120 });
    } catch {
      continue;
    }
    const bag = payload as { items?: unknown[]; entries?: unknown[]; messages?: unknown[] };
    const raw = bag?.items ?? bag?.entries ?? bag?.messages ?? [];
    const files = new Set<string>();
    let calls = 0;
    // timeline 条目的 timestamp 是 refetch 时间（今天），不是会话真实时间；
    // 用 agent json 的 createdAt 作为会话日期，避免所有会话都显示今天。
    let date = agent.createdAt.slice(0, 10);
    for (const value of Array.isArray(raw) ? raw : []) {
      const o = value as Record<string, unknown>;
      const item = (o.item && typeof o.item === "object" ? o.item : o) as Record<string, unknown>;
      const type = String(item.type ?? o.type ?? "");
      if (!/tool|edit|write|bash|command/i.test(type)) continue;
      calls++;
      const data = (item.data ?? item.detail ?? item.payload ?? {}) as Record<string, unknown>;
      collectFiles({ ...data, command: typeof item.text === "string" ? item.text : data.command }, files, norm, cwd);
    }
    if (calls === 0) continue;
    out.push({
      id: agent.id.slice(0, 8), date, title: agent.title || "(无标题)",
      provider: agent.provider, calls, files: [...files].slice(0, 30), covered: true,
    });
  }
  return out;
}

export function buildArchive(cwd: string, apiSessions: AgentSession[] = []): Archive {
  const readme = readIf(findFile(cwd, ["README.md", "readme.md", "README.MD"]));
  const changelog = readIf(findFile(cwd, ["CHANGELOG.md", "CHANGELOG.MD"]));
  const agents = readIf(findFile(cwd, ["AGENTS.md", "agents.md"]));
  const changes = parseChangelog(changelog);

  const agentLines = agents.split("\n");
  const idx = agentLines.findIndex(l => l.includes("一句话"));
  const oneLiner = (idx >= 0 ? agentLines[idx + 1] : "")?.replace(/^>\s*/, "").trim()
    || readme.split("\n").filter(l => l.trim() && !l.startsWith("#"))[0]?.trim() || "";
  const repoMatch = (agents + "\n" + readme).match(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+/);

  const pros = sectionsOf(readme, ["功能", "特性", "优点"]);
  const cons = [
    ...sectionsOf(readme, ["已知限制", "限制"]),
    ...changes.flatMap(c => c.sections.filter(s => /已知取舍|限制|注意/.test(s.title)).flatMap(s => s.items)),
  ];
  // 显式计划章节优先；没有则从「已知取舍/限制」里挑带「不支持/仍需/未来/待」的条目作候选（标注为推断）
  const explicitPlanning = changes.flatMap(c => c.sections.filter(s => /计划|路线|规划|待办|TODO/.test(s.title)).flatMap(s => s.items));
  const inferred = [...new Set(cons)].filter(s => /不支持|仍需|未来|待|没有|无法/.test(s)).slice(0, 8).map(s => `（从限制推断）${s}`);
  const planning = [...explicitPlanning, ...inferred];

  const sessions = [...agentSessions(cwd), ...apiSessions].sort((a, b) => a.date.localeCompare(b.date));
  const sources = [readme && "README.md", changelog && "CHANGELOG.md", agents && "AGENTS.md", sessions.length && "会话 jsonl"].filter(Boolean) as string[];
  const warnings: string[] = [];
  if (!readme) warnings.push("没有 README，功能描述可能不全");
  if (!changelog) warnings.push("没有 CHANGELOG，迭代记录只能靠会话时间线");
  if (!sources.length) warnings.push("这个项目没有可取档案的资料");

  return {
    cwd,
    name: basename(cwd),
    oneLiner: oneLiner.slice(0, 300),
    repo: repoMatch?.[0] ?? "",
    overview: readme.slice(0, 8000),
    pros: pros.slice(0, 20),
    cons: [...new Set(cons)].slice(0, 20),
    planning: planning.slice(0, 20),
    changes: changes.slice(0, 30),
    sessions,
    architecture: buildArchitecture(cwd),
    sources,
    warnings,
  };
}
