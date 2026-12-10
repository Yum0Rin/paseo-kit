/**
 * 无人值守模式切换：Qoder 文档明确「Goal 不改变权限模式，需无人值守时自行切 auto/yolo」。
 * Paseo 的 setAgentMode 只在 DaemonClient 上，插件 context.paseo 没有——这里另开一条 daemon 连接（同 names.ts）。
 * 模式名各 provider 不统一：只在 availableModes 里真实存在时才切，按优先级挑。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";

const configPath = join(homedir(), ".paseo", "config.json");
const credentialPath = join(homedir(), ".paseo", "local-credential");

let clientPromise: Promise<DaemonClient> | null = null;

function daemonUrl(): string {
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8")) as { daemon?: { listen?: string } };
    const listen = config.daemon?.listen?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (listen) return `ws://${listen}/ws`;
  } catch { /* 用默认端口 */ }
  return "ws://127.0.0.1:6767/ws";
}

function daemon(): Promise<DaemonClient> {
  if (!clientPromise) {
    const connect = (async () => {
      let token: string | undefined;
      try { token = readFileSync(credentialPath, "utf8").trim() || undefined; } catch { /* ignore */ }
      const client = new DaemonClient({
        url: daemonUrl(),
        clientId: "cid_workflow_mode",
        clientType: "cli",
        connectTimeoutMs: 8000,
        reconnect: { enabled: false },
        ...(token ? { localCredential: () => token } : {}),
      });
      await client.connect();
      return client;
    })();
    clientPromise = connect;
    connect.catch(() => { if (clientPromise === connect) clientPromise = null; });
  }
  return clientPromise;
}

/** 无人值守模式候选（按优先级），只在 availableModes 里真实存在时才用 */
const AUTONOMOUS_PRIORITY = ["yolo", "fullAccess", "bypass_permissions", "auto", "acceptEdits", "build"];

export interface ModeChoice { id: string; label: string; candidate: boolean }

/** 读 agent 的可用模式 + 当前模式（通过 context.paseo 的 handle.current()，最稳） */
export function modesFromHandle(current: unknown): { modes: ModeChoice[]; currentId: string | null } {
  const o = current as { availableModes?: Array<{ id: string; label: string }>; currentModeId?: string | null; modeId?: string | null } | null;
  const modes = Array.isArray(o?.availableModes)
    ? o.availableModes.map(m => ({ id: String(m.id ?? ""), label: String(m.label ?? m.id ?? ""), candidate: AUTONOMOUS_PRIORITY.includes(String(m.id ?? "")) }))
    : [];
  return { modes, currentId: o?.currentModeId ?? o?.modeId ?? null };
}

/** 从候选里挑一个无人值守模式（优先 yolo > fullAccess > ...） */
export function pickAutonomousMode(modes: ModeChoice[]): ModeChoice | null {
  for (const id of AUTONOMOUS_PRIORITY) {
    const m = modes.find(x => x.id.toLowerCase() === id.toLowerCase() && x.candidate);
    if (m) return m;
  }
  return null;
}

export interface ModeResult { ok: boolean; message: string; modeId?: string; priorModeId?: string | null }

/** 切到无人值守模式；返回原模式供恢复。priorModeId 由调用方持久化。第二个参数必须是 handle.current() 的 agent 快照 */
export async function setUnattendedMode(agentId: string, agentSnapshot: unknown, priorModeId: string | null): Promise<ModeResult> {
  const { modes, currentId } = modesFromHandle(agentSnapshot);
  if (!modes.length) return { ok: false, message: "读不到这个 provider 的可用模式，无法自动切无人值守" };
  const chosen = pickAutonomousMode(modes);
  if (!chosen) return { ok: false, message: `这个 provider 没有无人值守模式（可用：${modes.map(m => m.id).join(", ")}）` };
  const prior = priorModeId ?? currentId ?? null;
  if (currentId && currentId.toLowerCase() === chosen.id.toLowerCase()) {
    return { ok: true, message: `已是无人值守模式 ${chosen.label}`, modeId: chosen.id, priorModeId: prior };
  }
  try {
    const client = await daemon();
    await client.setAgentMode(agentId, chosen.id);
    return { ok: true, message: `已切无人值守模式 ${chosen.label}（原模式 ${prior ?? "未知"} 已记录，关闭目标时恢复）`, modeId: chosen.id, priorModeId: prior };
  } catch (error) {
    return { ok: false, message: `切换模式失败：${(error as Error)?.message ?? error}` };
  }
}

/** 恢复原模式 */
export async function restoreMode(agentId: string, priorModeId: string | null | undefined): Promise<ModeResult> {
  if (!priorModeId) return { ok: false, message: "没有记录原模式，无需恢复" };
  try {
    const client = await daemon();
    await client.setAgentMode(agentId, priorModeId);
    return { ok: true, message: `已恢复原模式 ${priorModeId}`, modeId: priorModeId };
  } catch (error) {
    return { ok: false, message: `恢复模式失败：${(error as Error)?.message ?? error}` };
  }
}
