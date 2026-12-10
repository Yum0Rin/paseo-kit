import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { workflowRoot } from "./store";

/**
 * 自动命名：把 agent 与「单会话工作区」的显示名换成模型摘要生成的名字。
 *
 * 插件自己的 PaseoApi 没有改 agent 名的能力，所以另开一条 daemon 连接
 * （走 update_agent_request / workspace.title.set.request）来做。
 * provider 常常在每轮结束后再写一次自己的自动标题，因此落地后还要复查两次。
 */

const namesPath = join(workflowRoot, "names.json");
const configPath = join(homedir(), ".paseo", "config.json");
const credentialPath = join(homedir(), ".paseo", "local-credential");
const workspacesPath = join(homedir(), ".paseo", "projects", "workspaces.json");
const agentsRoot = join(homedir(), ".paseo", "agents");

/** 隔多久复查：要盖过 provider / Paseo 自己的自动标题 */
const RECHECK_DELAYS = [15_000, 45_000];

interface NamedState {
  name: string;
  revision: string;
  workspaceId: string | null;
  renamed: boolean;
  single: boolean;
  workspaceNamed: boolean;
  at: string;
}

type NamedCache = Record<string, NamedState>;

const timers = new Set<ReturnType<typeof setTimeout>>();

export function disposeNameTimers(): void {
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
}

let clientPromise: Promise<DaemonClient> | null = null;

function daemonUrl(): string {
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8")) as { daemon?: { listen?: string } };
    const listen = config.daemon?.listen?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (listen) return `ws://${listen}/ws`;
  } catch {
    // 读不到配置就用默认端口
  }
  return "ws://127.0.0.1:6767/ws";
}

function localCredential(): (() => string | undefined) | undefined {
  try {
    const token = readFileSync(credentialPath, "utf8").trim();
    return token ? () => token : undefined;
  } catch {
    return undefined;
  }
}

async function daemon(): Promise<DaemonClient> {
  if (!clientPromise) {
    const connect = (async () => {
      const credential = localCredential();
      const client = new DaemonClient({
        url: daemonUrl(),
        // daemon 只接受 plugin:<id> 形式的插件 clientId，带后缀会被判非法；
        // 这里用普通客户端身份另开一条连接，不和插件自身会话抢 id
        clientId: "cid_workflow_namer",
        clientType: "cli",
        connectTimeoutMs: 8_000,
        reconnect: { enabled: false },
        ...(credential ? { localCredential: credential } : {}),
      });
      await client.connect();
      return client;
    })();
    clientPromise = connect;
    connect.catch(() => {
      if (clientPromise === connect) clientPromise = null;
    });
  }
  return clientPromise;
}

function dropClient(): void {
  const pending = clientPromise;
  clientPromise = null;
  void pending?.then((client) => client.close()).catch(() => undefined);
}

export async function renameAgent(agentId: string, name: string): Promise<boolean> {
  try {
    const client = await daemon();
    await client.updateAgent(agentId, { name });
    return true;
  } catch (error) {
    dropClient();
    console.log(`[workflow] 改 agent 名失败 ${agentId.slice(0, 8)}: ${(error as Error)?.message ?? error}`);
    return false;
  }
}

export async function nameWorkspace(workspaceId: string, name: string): Promise<boolean> {
  try {
    const client = await daemon();
    await client.setWorkspaceTitle(workspaceId, name);
    return true;
  } catch (error) {
    dropClient();
    console.log(`[workflow] 改工作区名失败 ${workspaceId}: ${(error as Error)?.message ?? error}`);
    return false;
  }
}

function entryAgent(entry: unknown): { workspaceId?: string | null } | null {
  if (!entry || typeof entry !== "object") return null;
  const wrapped = (entry as { agent?: unknown }).agent;
  return (wrapped ?? entry) as { workspaceId?: string | null };
}

/** 只有单会话工作区才跟着会话改名，多会话共用工作区保持人工/首个会话的名字 */
export async function isSingleAgentWorkspace(workspaceId: string | null): Promise<boolean> {
  if (!workspaceId) return false;
  try {
    const client = await daemon();
    const result = await client.fetchAgents({
      filter: { includeArchived: false },
      page: { limit: 200 },
    });
    const entries = Array.isArray(result.entries) ? result.entries : [];
    const count = entries.filter((entry) => entryAgent(entry)?.workspaceId === workspaceId).length;
    return count <= 1;
  } catch (error) {
    dropClient();
    console.log(`[workflow] 统计工作区会话失败 ${workspaceId}: ${(error as Error)?.message ?? error}`);
    return false;
  }
}

function loadState(): NamedCache {
  try {
    return existsSync(namesPath) ? (JSON.parse(readFileSync(namesPath, "utf8")) as NamedCache) : {};
  } catch {
    return {};
  }
}

/** UI 用：agentId → 模型起的可读名，供任务板 owner 显示，不再露 8 位 id 前缀。 */
export function agentDisplayNames(): Record<string, string> {
  const state = loadState();
  const out: Record<string, string> = {};
  for (const [id, value] of Object.entries(state)) {
    if (value?.name) out[id] = value.name;
  }
  return out;
}

function saveState(state: NamedCache): void {
  try {
    writeFileSync(namesPath, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // 写不进去只影响复查，不影响本轮改名
  }
}

function readAgentTitle(agentId: string): string | null {
  try {
    for (const dir of readdirSync(agentsRoot)) {
      const path = join(agentsRoot, dir, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const meta = JSON.parse(readFileSync(path, "utf8")) as { title?: string | null };
      return meta.title ?? null;
    }
  } catch {
    // 读不到就不复查
  }
  return null;
}

function readWorkspaceTitle(workspaceId: string): string | null {
  try {
    const list = JSON.parse(readFileSync(workspacesPath, "utf8")) as Array<{
      workspaceId?: string;
      title?: string | null;
    }>;
    const found = list.find((workspace) => workspace.workspaceId === workspaceId);
    return found?.title ?? null;
  } catch {
    return null;
  }
}

async function reassert(options: {
  agentId: string;
  workspaceId: string | null;
  name: string;
  workspaceNamed: boolean;
  isCurrent?: () => boolean;
}): Promise<void> {
  const { agentId, workspaceId, name, workspaceNamed, isCurrent } = options;
  if (isCurrent && !isCurrent()) return;
  const currentAgent = readAgentTitle(agentId);
  if (currentAgent !== null && currentAgent !== name) await renameAgent(agentId, name);
  if (isCurrent && !isCurrent()) return;
  if (!workspaceNamed || !workspaceId) return;
  const currentWorkspace = readWorkspaceTitle(workspaceId);
  if (currentWorkspace !== null && currentWorkspace !== name) await nameWorkspace(workspaceId, name);
}

/**
 * 一轮结束后调用：先改 agent 名，再改单会话工作区名，然后隔一会儿复查，
 * 把 provider / Paseo 随后写上的自动标题盖回去。同一版摘要只做一次。
 */
export async function applyNames(options: {
  agentId: string;
  workspaceId: string | null;
  name: string;
  revision: string;
  isCurrent?: () => boolean;
}): Promise<void> {
  const { agentId, workspaceId, name, revision, isCurrent } = options;
  if (isCurrent && !isCurrent()) return;
  const state = loadState();
  const previous = state[agentId];
  const sameSummary = previous?.name === name && previous?.revision === revision;
  // 同一版摘要已经落地（agent 名改过，单会话的工作区也改过）就不再打扰 daemon
  if (sameSummary && previous.renamed && (!previous.single || previous.workspaceNamed)) return;

  const single = sameSummary ? previous.single : await isSingleAgentWorkspace(workspaceId);
  if (isCurrent && !isCurrent()) return;
  const renamed = await renameAgent(agentId, name);
  if (isCurrent && !isCurrent()) return;
  const workspaceNamed = single && workspaceId ? await nameWorkspace(workspaceId, name) : false;
  if (isCurrent && !isCurrent()) return;
  state[agentId] = { name, revision, workspaceId, renamed, single, workspaceNamed, at: new Date().toISOString() };
  saveState(state);
  console.log(
    `[workflow] 改名 ${agentId.slice(0, 8)} → ${name}${workspaceNamed ? `（工作区 ${workspaceId}）` : ""}`,
  );

  if (!renamed && !workspaceNamed) return;
  for (const delay of RECHECK_DELAYS) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      void reassert({ agentId, workspaceId, name, workspaceNamed, isCurrent }).catch(() => undefined);
    }, delay);
    timers.add(timer);
  }
}
