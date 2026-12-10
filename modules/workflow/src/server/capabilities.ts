import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { workflowRoot } from "./store";
import { agentDisplayNames } from "./names";

/** Qoder 用 settings.enabledPlugins + installed_plugins_v2.json + skill-usage.json 三层管能力，这里把 Paseo 侧对应物扫出来。 */

interface McpRef {
  name: string;
  via: "shim" | "direct" | "url" | "other";
  target: string;
}

interface ProviderRow {
  id: string;
  command: string;
  model?: string;
  mcpServers: McpRef[];
  hasEnv: boolean;
}

interface SkillRow {
  namespace: string;
  name: string;
  description: string;
  root: string;
  hasScripts: boolean;
}

interface PluginRow {
  id: string;
  name?: string;
  description?: string;
  enabled: boolean;
  path: string;
  source: string;
  extensionPoints: string[];
}

interface UsageRow {
  key: string;
  usageCount: number;
  lastUsedAt?: string;
}

type SkillUsage = Record<string, { usageCount: number; lastUsedAt: string }>;

const usagePath = join(workflowRoot, "skill-usage.json");

/** 各 provider 的 skills 目录（opencode 是本机主用目录，其余是 provider 自己的 home）。 */
const SKILL_ROOTS: Array<{ namespace: string; path: string }> = [
  { namespace: "opencode", path: join(homedir(), ".config", "opencode", "skills") },
  { namespace: "paseo", path: join(homedir(), ".paseo", "skills") },
  { namespace: "qoder", path: join(homedir(), ".qoder-cn", "skills") },
  { namespace: "claude", path: join(homedir(), ".claude", "skills") },
  { namespace: "codebuddy", path: join(homedir(), ".codebuddy-cn2", "skills") },
];

function readJson(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    console.log(`[cap] 读 ${path} 失败：${(error as Error)?.message ?? error}`);
    return null;
  }
}

function asArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return [value];
  return [];
}

function classifyMcp(name: string, raw: unknown): McpRef {
  const entry = (raw ?? {}) as Record<string, unknown>;
  const url = typeof entry.url === "string" ? entry.url : "";
  const args = asArray(entry.args).join(" ");
  const command = typeof entry.command === "string" ? entry.command : asArray(entry.command)[0] ?? "";
  if (url) return { name, via: "url", target: url };
  if (/firefox-mcp-shared/i.test(args) || /shim\.py/i.test(args)) return { name, via: "shim", target: args.split(" ").find((a) => /shim|firefox/i.test(a)) ?? command };
  if (command || args) return { name, via: "direct", target: `${command} ${args}`.trim().slice(0, 160) };
  return { name, via: "other", target: typeof entry.type === "string" ? entry.type : "未知" };
}

function scanProviders(config: Record<string, unknown> | null): ProviderRow[] {
  const providers = ((config?.agents as Record<string, unknown> | undefined)?.providers ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(providers).map(([id, entry]) => {
    const commandParts = asArray(entry.command);
    const modelIndex = commandParts.findIndex((part) => /--?model/.test(part));
    const mcp = (entry.mcpServers ?? {}) as Record<string, unknown>;
    return {
      id,
      command: commandParts.map((p) => basename(p.replace(/\\/g, "/"))).join(" ") || String(entry.extends ?? ""),
      model: modelIndex >= 0 ? commandParts[modelIndex + 1] : undefined,
      mcpServers: Object.entries(mcp).map(([name, raw]) => classifyMcp(name, raw)),
      hasEnv: Boolean(entry.env && Object.keys(entry.env as object).length),
    };
  });
}

function parseSkillMd(path: string): { name: string; description: string } {
  try {
    const text = readFileSync(path, "utf8");
    const front = text.match(/^---\n([\s\S]*?)\n---/);
    const body = front?.[1] ?? text.slice(0, 400);
    const name = body.match(/^\s*name:\s*(.+)$/m)?.[1]?.trim();
    const description = body.match(/^\s*description:\s*(.+)$/m)?.[1]?.trim();
    return { name: name ?? "", description: (description ?? "").replace(/^["']|["']$/g, "").slice(0, 160) };
  } catch {
    return { name: "", description: "" };
  }
}

function scanSkills(): SkillRow[] {
  const rows: SkillRow[] = [];
  for (const root of SKILL_ROOTS) {
    if (!existsSync(root.path)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root.path);
    } catch {
      continue;
    }
    for (const dir of entries) {
      const full = join(root.path, dir);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      const md = existsSync(join(full, "SKILL.md")) ? join(full, "SKILL.md") : null;
      if (!md) continue;
      const meta = parseSkillMd(md);
      rows.push({
        namespace: root.namespace,
        name: meta.name || dir,
        description: meta.description || "（SKILL.md 缺 description）",
        root: root.path,
        hasScripts: existsSync(join(full, "scripts")),
      });
    }
  }
  return rows.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
}

function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "历史版本" || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

function scanPlugins(config: Record<string, unknown> | null): PluginRow[] {
  const plugins = (config?.plugins ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(plugins).map(([id, entry]) => {
    const path = typeof entry.path === "string" ? entry.path : "";
    const points = new Set<string>();
    for (const full of sourceFiles(path)) {
      let text = "";
      try {
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const match of text.matchAll(/\b(add[A-Z][A-Za-z]+|registerProvider|registerUsageSource|registerSettings|addHook|handle)\s*\(/g)) {
        points.add(match[1]);
      }
      for (const match of text.matchAll(/addHook\(\s*"([^"]+)"/g)) points.add(`hook:${match[1]}`);
      for (const match of text.matchAll(/defineAgentTool\(\{[\s\S]{0,80}?name:\s*"([^"]+)"/g)) points.add(`tool:${match[1]}`);
    }
    const manifest = readJson(join(path, "paseo-plugin.json"));
    return {
      id,
      name: typeof manifest?.name === "string" ? manifest.name : undefined,
      description: typeof manifest?.description === "string" ? manifest.description : undefined,
      enabled: entry.enabled !== false,
      path,
      source: typeof entry.source === "string" ? entry.source : "local",
      extensionPoints: [...points].sort(),
    };
  });
}

export function readSkillUsage(): SkillUsage {
  return (readJson(usagePath) as SkillUsage | null) ?? {};
}

/** 记账格式照抄 Qoder：`"命名空间:技能名": { usageCount, lastUsedAt }`。 */
export function recordSkillUse(namespace: string, name: string, actor: string): { ok: boolean; message: string } {
  const key = namespace ? `${namespace}:${name}` : name;
  const usage = readSkillUsage();
  const current = usage[key] ?? { usageCount: 0, lastUsedAt: "" };
  const at = new Date().toISOString();
  usage[key] = { usageCount: current.usageCount + 1, lastUsedAt: at };
  try {
    mkdirSync(workflowRoot, { recursive: true });
    writeFileSync(usagePath, `${JSON.stringify(usage, null, 2)}\n`, "utf8");
  } catch (error) {
    return { ok: false, message: `写 skill-usage.json 失败：${(error as Error)?.message ?? error}` };
  }
  void actor;
  return { ok: true, message: `${key} 第 ${usage[key].usageCount} 次使用` };
}

function collectDrift(providers: ProviderRow[], plugins: PluginRow[], skills: SkillRow[]): Array<{ level: "warn" | "info"; text: string }> {
  const drift: Array<{ level: "warn" | "info"; text: string }> = [];
  const enabled = providers.filter((p) => p.id);
  for (const provider of enabled) {
    for (const mcp of provider.mcpServers) {
      if (/firefox/i.test(mcp.name) && mcp.via !== "shim") {
        drift.push({ level: "warn", text: `${provider.id} 的 ${mcp.name} 走 ${mcp.via}（${mcp.target}），未统一走 firefox-mcp-shared shim：多 agent 并发会抢同一个浏览器` });
      }
    }
  }
  for (const plugin of plugins) {
    if (plugin.enabled && (!plugin.path || !existsSync(plugin.path))) {
      drift.push({ level: "warn", text: `插件 ${plugin.id} 已启用但路径不存在：${plugin.path || "（缺 path）"}` });
    }
    const unused = ["addAgentPanel", "addComposerPill", "addHeaderButton", "addTimelineRenderer", "addAttachmentSource", "registerUsageSource"];
    const hit = unused.filter((point) => !plugin.extensionPoints.includes(point));
    if (plugin.extensionPoints.length && hit.length === unused.length) {
      drift.push({ level: "info", text: `插件 ${plugin.id} 还没用这些空着的扩展点：${hit.slice(0, 3).join("/")}…` });
    }
  }
  const seen = new Map<string, string[]>();
  for (const skill of skills) {
    seen.set(skill.name, [...(seen.get(skill.name) ?? []), skill.namespace]);
  }
  for (const [name, namespaces] of seen) {
    if (namespaces.length > 1) drift.push({ level: "info", text: `技能 ${name} 在 ${namespaces.join(" / ")} 各有一份副本（改一份不会同步另一份）` });
  }
  if (!skills.some((s) => s.namespace === "paseo")) {
    drift.push({ level: "info", text: "~/.paseo/skills 不存在：Paseo 自己的技能仍散在 opencode 目录，换 provider 就看不到" });
  }
  return drift.sort((a, b) => (a.level === b.level ? 0 : a.level === "warn" ? -1 : 1));
}

/** 会话真实加载了哪些技能：commands() 由 provider 现答，目录扫不出来。 */
export async function readAgentSkills(paseo: unknown, agentId: string): Promise<{ agentId: string; error: string | null; commands: Array<{ name: string; description?: string }> }> {
  try {
    const handle = (paseo as { agents: { ref: (id: string) => { commands?: (o?: unknown) => Promise<Record<string, unknown>> } } }).agents.ref(agentId);
    const result = (await handle.commands?.({})) ?? null;
    const payload = (result ?? {}) as Record<string, unknown>;
    const buckets = [payload.commands, payload.skills, payload.slashCommands, payload.entries].filter(Array.isArray) as unknown[][];
    const flat = buckets.flat();
    const names = new Map<string, string | undefined>();
    for (const item of flat) {
      if (typeof item === "string") names.set(item, undefined);
      else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name : typeof rec.command === "string" ? rec.command : typeof rec.title === "string" ? rec.title : null;
        if (name) names.set(name.replace(/^\//, ""), typeof rec.description === "string" ? rec.description : undefined);
      }
    }
    const error = typeof payload.error === "string" ? payload.error : null;
    return { agentId, error, commands: [...names].map(([name, description]) => ({ name, description })) };
  } catch (error) {
    return { agentId, error: (error as Error)?.message ?? String(error), commands: [] };
  }
}

export async function inspectCapabilities(paseo: unknown, agentId?: string): Promise<{
  generatedAt: string;
  plugins: PluginRow[];
  providers: ProviderRow[];
  skills: SkillRow[];
  usage: UsageRow[];
  drift: Array<{ level: "warn" | "info"; text: string }>;
  agentSkills: { agentId: string; error: string | null; commands: Array<{ name: string; description?: string }> } | null;
}> {
  const config = readJson(join(homedir(), ".paseo", "config.json"));
  const providers = scanProviders(config);
  const plugins = scanPlugins(config);
  const skills = scanSkills();
  const usageMap = readSkillUsage();
  const usage: UsageRow[] = Object.entries(usageMap)
    .map(([key, v]) => ({ key, usageCount: v.usageCount, lastUsedAt: v.lastUsedAt }))
    .sort((a, b) => b.usageCount - a.usageCount);
  const target = agentId || Object.keys(agentDisplayNames())[0];
  const agentSkills = target ? await readAgentSkills(paseo, target) : null;
  return {
    generatedAt: new Date().toISOString(),
    plugins,
    providers,
    skills,
    usage,
    drift: collectDrift(providers, plugins, skills),
    agentSkills,
  };
}

/** 面板点「触发」时发斜杠命令；返回给 UI 的 message 说明是否投递成功（投递≠生效）。 */
export async function runSkill(paseo: unknown, agentId: string, name: string, args?: string): Promise<{ ok: boolean; message: string }> {
  try {
    const handle = (paseo as { agents: { ref: (id: string) => { send: (text: string) => Promise<void> } } }).agents.ref(agentId);
    const command = name.startsWith("/") ? name : `/${name}`;
    await handle.send(args ? `${command} ${args}` : command);
    recordSkillUse("", name.replace(/^\//, ""), "user:parity");
    return { ok: true, message: `已发送 ${command}（会话是否真加载该技能，看它的回复）` };
  } catch (error) {
    return { ok: false, message: `发送失败：${(error as Error)?.message ?? error}` };
  }
}
