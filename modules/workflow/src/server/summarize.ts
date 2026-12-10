import { existsSync, readFileSync, writeFileSync, statSync, openSync, readSync, closeSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { secret } from "./secrets.mjs";

/** 摘要缓存：一个会话一条，供 workspace 改名与任务板卡片复用 */
const cachePath = join(homedir(), ".paseo", "workflow", "summaries.json");
const configPath = join(homedir(), ".paseo", "usage-widget.json");

export interface Summary {
  name: string;
  goal: string;
  note: string;
  receipt: string;
  /** 生成时的 lastUserMessageAt，用来判断是否需要重算 */
  src: string;
  at: string;
}

type Cache = Record<string, Summary>;

let cache: Cache | null = null;
const inFlight = new Set<string>();
/** 失败重试间隔：同一个会话 5 分钟内不再尝试，避免每 10 秒空转 */
const attempted = new Map<string, number>();

function load(): Cache {
  if (cache) return cache;
  try {
    cache = existsSync(cachePath) ? (JSON.parse(readFileSync(cachePath, "utf8")) as Cache) : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save(next: Cache): void {
  cache = next;
  try {
    writeFileSync(cachePath, JSON.stringify(next, null, 2), "utf8");
  } catch {
    // 写不进去就算了，下次再试
  }
}

export function readSummary(agentId: string): Summary | undefined {
  return load()[agentId];
}

interface SummaryModelConfig {
  baseUrl: string;
  apiKey: string;
  /** 按顺序试，前一个 429/超时就换下一个 */
  models: string[];
}

/** 兜底：沿用旧的 DeepSeek 配置 */
const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

/**
 * 起名用哪个模型：优先读 `~/.paseo/usage-widget.json` 的 `summary` 段
 * （默认配成智谱 glm-4.7-flash，固定免费）；没配才退回 deepseekApiKey + deepseek-chat。
 * 两处 Key 都可以留空，回落中央密钥库 `~/.paseo/secrets.json` 的 `glm` / `deepseek`。
 */
function modelConfig(): SummaryModelConfig | undefined {
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      deepseekApiKey?: string;
      summary?: { baseUrl?: string; apiKey?: string; models?: string[] };
    };
    const summary = config.summary;
    const summaryKey = summary?.apiKey?.trim() || secret("glm");
    if (summary?.baseUrl && summaryKey && summary.models?.length) {
      return { baseUrl: summary.baseUrl, apiKey: summaryKey, models: summary.models };
    }
    const deepseekKey = config.deepseekApiKey?.trim() || secret("deepseek");
    if (deepseekKey) {
      return { baseUrl: DEEPSEEK_URL, apiKey: deepseekKey, models: ["deepseek-chat"] };
    }
  } catch {
    // 配置读不到就当没配
  }
  return undefined;
}

const transcriptIndex = new Map<string, string>();
let indexedAt = 0;

function refreshIndex(): void {
  if (Date.now() - indexedAt < 60_000) return;
  indexedAt = Date.now();
  for (const provider of [".codebuddy-cn2", ".codebuddy"]) {
    const projects = join(homedir(), provider, "projects");
    if (!existsSync(projects)) continue;
    for (const dir of readdirSync(projects)) {
      const path = join(projects, dir);
      let files: string[];
      try {
        files = readdirSync(path);
      } catch {
        continue;
      }
      for (const file of files) {
        if (file.endsWith(".jsonl")) transcriptIndex.set(file.slice(0, -6), join(path, file));
      }
    }
  }
}

/** 读文件的一段；起止越界时自己夹住 */
function readSlice(path: string, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  return buffer;
}

/**
 * 去掉 paseo 注入消息的包装：agent 之间派单时会写成
 * `<paseo-system ...>你的任务：…</paseo-system>`，正文在包裹里。
 * 剩下仍以 `<` 开头的（工具回执、系统提示）一律丢掉。
 */
export function cleanMessage(raw: string): string {
  let text = raw.trim();
  const wrapper = text.match(/^<paseo-system\b[^>]*>\s*/i);
  if (wrapper) {
    text = text.slice(wrapper[0].length).trim();
    text = text.replace(/<\/paseo-system>\s*$/i, "").trim();
  }
  if (!text || text.startsWith("<")) return "";
  return text;
}

/** 把一段 jsonl 里的对话抽出来；半行（切片边界）解析失败就跳过 */
function digestEntries(buffer: Buffer): Array<{ role: string; text: string }> {
  const entries: Array<{ role: string; text: string }> = [];
  for (const line of buffer.toString("utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (entry.type !== "message") continue;
    const parts = Array.isArray(entry.content) ? entry.content : [];
    const text = parts
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? String((part as { text: string }).text)
          : "",
      )
      .join("");
    const cleaned = cleanMessage(text);
    if (!cleaned) continue;
    entries.push({ role: String(entry.role ?? ""), text: cleaned });
  }
  return entries;
}

/**
 * 取会话的开场与结尾：首条用户、末条用户、末条助手。
 * 开场单独读文件头——长会话（几 MB）只读末尾会拿不到首条消息，
 * 之前就是这样把整段摘要判成「无正文」而放弃。
 */
export function transcriptDigest(sessionId: string): { first: string; lastUser: string; lastAssistant: string } | null {
  refreshIndex();
  const path = transcriptIndex.get(sessionId);
  if (!path) return null;
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  const head = digestEntries(readSlice(path, 0, Math.min(size, 256_000)));
  const tailStart = Math.max(0, size - 400_000);
  const tail = digestEntries(readSlice(path, tailStart, size - tailStart));

  let first = "";
  for (const entry of head) {
    if (entry.role === "user") {
      first = entry.text;
      break;
    }
  }
  let lastUser = "";
  let lastAssistant = "";
  for (const entry of tail) {
    if (entry.role === "user") lastUser = entry.text;
    else if (entry.role === "assistant") lastAssistant = entry.text;
  }
  const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
  return { first: clip(first, 600), lastUser: clip(lastUser, 400), lastAssistant: clip(lastAssistant, 900) };
}

const SYSTEM_PROMPT = `你在给一个 AI 编程会话起名字，并抽取任务板字段。只输出 JSON，不要解释。
要求：
1. name：中文，格式「主题：要点1、要点2」，6-24 个字，必须具体（写出做了什么、关键取舍或结论），禁止「优化代码」「修复问题」这种空话，不要书名号或引号。
2. goal：一句话完成标准，20-40 字。
3. note：一句话当前状态，写清做到哪了，20-40 字。
4. receipt：一句话交付结果，包含关键证据（数字、文件、命令、验证结论），30-60 字。
5. 全部用简体中文；不要出现「用户」「助手」这类词。`;

type Digest = { first: string; lastUser: string; lastAssistant: string };

/** 跨 provider 兜底：本地没有正文时，用 daemon 的时间线取同样的四段素材 */
export async function timelineDigest(paseo: unknown, agentId: string): Promise<Digest | null> {
  try {
    const handle = (paseo as { agents: { ref: (id: string) => unknown } }).agents.ref(agentId) as {
      timeline: { refetch: (options: Record<string, unknown>) => Promise<unknown> };
    };
    const payload = (await Promise.race([
      handle.timeline.refetch({ direction: "tail", limit: 160 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeline timeout")), 10_000)),
    ])) as { items?: unknown; entries?: unknown };
    const raw = payload.items ?? payload.entries;
    const items = Array.isArray(raw) ? raw : [];
    let first = "";
    let lastUser = "";
    let lastAssistant = "";
    for (const item of items) {
      // daemon 返回的是 { provider, item } 包装层，真正的条目在里面
      const entry = ((item as { item?: unknown }).item ?? item) as { type?: string; text?: string; content?: unknown };
      if (!entry || typeof entry !== "object") continue;
      const raw =
        typeof entry.text === "string"
          ? entry.text
          : typeof entry.content === "string"
            ? entry.content
            : "";
      const text = cleanMessage(raw);
      if (!text) continue;
      if (entry.type === "user_message") {
        if (!first) first = text;
        lastUser = text;
      } else if (entry.type === "assistant_message") {
        lastAssistant = text;
      }
    }
    if (!first && !lastAssistant) {
      console.log(`[workflow] timeline 无对话 ${agentId.slice(0, 8)}（条目 ${items.length}）`);
      return null;
    }
    const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
    return { first: clip(first, 600), lastUser: clip(lastUser, 400), lastAssistant: clip(lastAssistant, 900) };
  } catch (error) {
    console.log(`[workflow] timeline 失败 ${agentId.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
    return null;
  }
}

type SummaryFields = { name?: string; goal?: string; note?: string; receipt?: string };

/** 模型偶尔会把 JSON 包在 ```json 代码块里，甚至前后带解释文字 */
export function parseJsonLoose(raw: string): SummaryFields {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) text = text.slice(first, last + 1);
  return JSON.parse(text) as SummaryFields;
}

async function callOnce(
  model: string,
  digest: { first: string; lastUser: string; lastAssistant: string },
  config: SummaryModelConfig,
): Promise<SummaryFields> {
  const body = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: `会话开场：\n${digest.first}\n\n最近一次要求：\n${digest.lastUser}\n\n最近一次回复：\n${digest.lastAssistant}`,
      },
    ],
    temperature: 0.3,
    response_format: { type: "json_object" },
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let response: Response;
  try {
    response = await fetch(config.baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    // 429 / 5xx 的正文对排查有用，别只剩状态码
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 160);
    } catch {
      detail = "";
    }
    throw new Error(`${model} ${response.status}${detail ? ` ${detail}` : ""}`);
  }
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const text = json.choices?.[0]?.message?.content ?? "";
  if (!text.trim()) throw new Error(`${model} 空回复`);
  return parseJsonLoose(text);
}

async function callModel(
  digest: { first: string; lastUser: string; lastAssistant: string },
  config: SummaryModelConfig,
) {
  const errors: string[] = [];
  for (const model of config.models) {
    try {
      return await callOnce(model, digest, config);
    } catch (error) {
      errors.push((error as Error)?.message ?? String(error));
    }
  }
  throw new Error(`摘要模型全部失败：${errors.join(" | ")}`);
}

/** 从 ~/.paseo/agents/* 里找这个 agent 的会话 id 与最近一条用户消息时间 */
function findAgentMeta(agentId: string): { sessionId?: string; lastUserMessageAt?: string } {
  const root = join(homedir(), ".paseo", "agents");
  try {
    for (const dir of readdirSync(root)) {
      const path = join(root, dir, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const meta = JSON.parse(readFileSync(path, "utf8")) as {
        lastUserMessageAt?: string;
        persistence?: { sessionId?: string };
      };
      return { sessionId: meta.persistence?.sessionId, lastUserMessageAt: meta.lastUserMessageAt };
    }
  } catch {
    // 读不到就当没有
  }
  return {};
}

/**
 * 生成或刷新摘要。同一会话 2 分钟内不重复调用；调用失败静默返回旧值，
 * 任务板宁可显示旧摘要，也不要因为模型超时空白。
 */
export async function refreshSummary(options: { agentId: string; paseo?: unknown; isCurrent?: () => boolean }): Promise<Summary | undefined> {
  const { agentId, paseo, isCurrent } = options;
  if (isCurrent && !isCurrent()) return load()[agentId];
  const current = load()[agentId];
  if (inFlight.has(agentId)) return current;

  const meta = findAgentMeta(agentId);
  const sessionId = meta.sessionId;
  const src = meta.lastUserMessageAt ?? "";
  if (current && current.src === src) return current;
  if (current && Date.now() - Date.parse(current.at) < 120_000) return current;
  if (!current && Date.now() - (attempted.get(agentId) ?? 0) < 300_000) return current;
  attempted.set(agentId, Date.now());

  const config = modelConfig();
  if (!config) return current;

  // 先读本地正文（codebuddy / workbuddy），读不到再走 daemon 时间线（opencode / copilot / 远程会话）
  let digest: Digest | null = sessionId ? transcriptDigest(sessionId) : null;
  if ((!digest || !digest.first) && paseo) digest = await timelineDigest(paseo, agentId);
  if (!digest || !digest.first) return current;

  inFlight.add(agentId);
  try {
    const result = await callModel(digest, config);
    const clean = (value: string | undefined, max: number) =>
      (value ?? "").replace(/^["「『]|["」』]$/g, "").replace(/\s+/g, " ").trim().slice(0, max);
    const summary: Summary = {
      name: clean(result.name, 40),
      goal: clean(result.goal, 80),
      note: clean(result.note, 80),
      receipt: clean(result.receipt, 120),
      src,
      at: new Date().toISOString(),
    };
    if (!summary.name) {
      console.log(`[workflow] 摘要缺 name ${agentId.slice(0, 8)}：${JSON.stringify(result).slice(0, 160)}`);
      return current;
    }
    const next = { ...load(), [agentId]: summary };
    if (isCurrent && !isCurrent()) return current;
    save(next);
    return summary;
  } catch (error) {
    console.log(`[workflow] 摘要模型失败 ${agentId.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
    return current;
  } finally {
    inFlight.delete(agentId);
  }
}
