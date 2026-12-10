import { appendEvent, readEvents } from "./store";
import type { permitViewSchema } from "../shared/parity";
import { z } from "zod";
import { agentDisplayNames } from "./names";

type PermitView = z.infer<typeof permitViewSchema>;

interface Decision {
  agentId: string;
  requestId: string;
  decision: "allow" | "deny";
  note?: string;
  ts: string;
}

const recent: Decision[] = [];
/** 目录摘要不带权限明细；生命周期事件只用来决定刷新哪些会话，展示仍读原生快照。 */
const permissionHints = new Map<string, Set<string>>();
let hintsRestored = false;
/** 原生快照没有等待时长，用首次见到的时间推算 */
const seenAt = new Map<string, number>();

export function rememberPermission(agentId: string, requestId: string): void {
  const ids = permissionHints.get(agentId) ?? new Set<string>();
  ids.add(requestId);
  permissionHints.set(agentId, ids);
}

export function forgetPermission(agentId: string, requestId: string): void {
  const ids = permissionHints.get(agentId);
  if (!ids) return;
  ids.delete(requestId);
  if (!ids.size) permissionHints.delete(agentId);
}

function restorePermissionHints(): void {
  if (hintsRestored) return;
  hintsRestored = true;
  for (const event of readEvents()) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    const agentId = typeof data.agentId === "string" ? data.agentId : "";
    if (!agentId) continue;
    if (event.type === "permission.requested") {
      const request = (data.request ?? {}) as Record<string, unknown>;
      const requestId = typeof request.id === "string" ? request.id : "";
      if (requestId) rememberPermission(agentId, requestId);
    } else if (event.type === "permission.resolved") {
      const requestId = typeof data.requestId === "string" ? data.requestId : "";
      if (requestId) forgetPermission(agentId, requestId);
    }
  }
}

type AgentsApi = {
  agents?: {
    list?: (options?: unknown) => Promise<unknown>;
    ref?: (id: string) => {
      respondToPermission?: (o: unknown) => Promise<void>;
      pendingPermissions?: unknown;
      current?: () => unknown;
      refresh?: () => unknown;
    };
  };
};

function asRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

/** 从各会话的原生快照里收 pendingPermissions，不在插件里另建一套审批状态。 */
export async function listPendingPermits(paseo: unknown): Promise<PermitView[]> {
  restorePermissionHints();
  let entries: unknown[] = [];
  try {
    const result = (await (paseo as AgentsApi)?.agents?.list?.({
      includeBackground: true,
      filter: { includeBackground: true },
      page: { limit: 100 },
    })) as { entries?: unknown[] } | null;
    entries = Array.isArray(result?.entries) ? result.entries : [];
  } catch (error) {
    console.log(`[permit] 读会话列表失败：${(error as Error)?.message ?? error}`);
  }

  // 后台工作区的 agent 可能被宿主目录省略，事件提示仍需能直接刷新。
  const summaries = new Map<string, Record<string, unknown>>();
  for (const raw of entries) {
    const summary = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const agentId = typeof summary.id === "string" ? summary.id : typeof summary.agentId === "string" ? summary.agentId : "";
    if (agentId) summaries.set(agentId, summary);
  }
  for (const agentId of permissionHints.keys()) {
    if (!summaries.has(agentId)) summaries.set(agentId, { id: agentId });
  }

  const names = agentDisplayNames();
  const now = Date.now();
  const rows: PermitView[] = [];
  for (const [agentId, summary] of summaries) {
    const handle = (paseo as AgentsApi)?.agents?.ref?.(agentId);
    let detail = handle?.current?.() ?? (handle && "pendingPermissions" in handle ? handle : null);
    if (!Array.isArray((detail as Record<string, unknown> | null)?.pendingPermissions) && (permissionHints.has(agentId) || summary.requiresAttention)) {
      try {
        await handle?.refresh?.();
        detail = handle?.current?.() ?? detail;
      } catch (error) {
        console.log(`[permit] 刷新 ${agentId.slice(0, 8)} 失败：${(error as Error)?.message ?? error}`);
      }
    }
    const agent = { ...summary, ...(detail && typeof detail === "object" ? detail : {}) };
    const pending = asRecords(agent.pendingPermissions);
    if (Array.isArray(agent.pendingPermissions)) {
      const pendingIds = new Set(pending.map((req) => typeof req.id === "string" ? req.id : ""));
      for (const requestId of permissionHints.get(agentId) ?? []) {
        if (!pendingIds.has(requestId)) forgetPermission(agentId, requestId);
      }
    }
    for (const req of pending) {
      const requestId = typeof req.id === "string" ? req.id : "";
      if (!requestId) continue;
      const key = `${agentId}:${requestId}`;
      if (!seenAt.has(key)) seenAt.set(key, now);
      const name = typeof req.name === "string" ? req.name : "unknown";
      const kind = ["tool", "plan", "question", "mode", "other"].includes(String(req.kind)) ? (req.kind as PermitView["kind"]) : "other";
      rows.push({
        agentId,
        agentTitle: (typeof agent.title === "string" && agent.title) || names[agentId] || undefined,
        provider: typeof agent.provider === "string" ? agent.provider : undefined,
        requestId,
        name,
        kind,
        title: typeof req.title === "string" ? req.title : undefined,
        description: typeof req.description === "string" ? req.description : undefined,
        actions: asRecords(req.actions)
          .filter((a) => typeof a.id === "string" && typeof a.label === "string")
          .map((a) => ({
            id: String(a.id),
            label: String(a.label),
            behavior: a.behavior === "deny" ? ("deny" as const) : ("allow" as const),
          })),
        pluginTool: /^(wf_|paseo_)/.test(name),
        waitingSeconds: Math.round((now - (seenAt.get(key) ?? now)) / 1000),
      });
    }
  }
  for (const key of [...seenAt.keys()]) {
    if (!rows.some((row) => `${row.agentId}:${row.requestId}` === key)) seenAt.delete(key);
  }
  return rows.sort((a, b) => b.waitingSeconds - a.waitingSeconds);
}

export function recentDecisions(): Decision[] {
  return recent;
}

/** 批准/拒绝：走原生 respondToPermission，回执再读一次快照确认（「我点了」≠「它通过了」）。 */
export async function decidePermit(
  paseo: unknown,
  input: { agentId: string; requestId: string; decision: "allow" | "deny"; note?: string; actionId?: string; interrupt?: boolean },
): Promise<{ ok: boolean; message: string }> {
  const handle = (paseo as AgentsApi)?.agents?.ref?.(input.agentId);
  if (!handle?.respondToPermission) return { ok: false, message: "当前 Paseo 版本没有 respondToPermission 接口，去会话里点" };
  const response =
    input.decision === "allow"
      ? { behavior: "allow", ...(input.actionId ? { selectedActionId: input.actionId } : {}) }
      : { behavior: "deny", ...(input.actionId ? { selectedActionId: input.actionId } : {}), ...(input.note ? { message: input.note } : {}), interrupt: input.interrupt ?? false };
  try {
    await handle.respondToPermission({ requestId: input.requestId, response });
  } catch (error) {
    appendEvent("permit.failed", { agentId: input.agentId, requestId: input.requestId, decision: input.decision, error: (error as Error)?.message ?? String(error) }, "user:parity");
    return { ok: false, message: `送出去了但被拒：${(error as Error)?.message ?? error}` };
  }
  const record: Decision = { agentId: input.agentId, requestId: input.requestId, decision: input.decision, note: input.note, ts: new Date().toISOString() };
  recent.unshift(record);
  recent.splice(30);
  appendEvent("permit.decided", { ...record, via: "panel" }, "user:parity");
  seenAt.delete(`${input.agentId}:${input.requestId}`);
  // 读回验证：先让快照刷新，还挂在 pending 里就是没生效
  await Promise.resolve(handle.refresh?.()).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const still = (await listPendingPermits(paseo)).some((row) => row.agentId === input.agentId && row.requestId === input.requestId);
  if (!still) forgetPermission(input.agentId, input.requestId);
  return {
    ok: !still,
    message: still
      ? `${input.decision === "allow" ? "批准" : "拒绝"}已发送但这条还挂在待审批（provider 可能只认它自己的按钮），去会话里点`
      : `已${input.decision === "allow" ? "批准" : "拒绝"} ${input.requestId.slice(0, 8)}${input.note ? ` · ${input.note.slice(0, 30)}` : ""}`,
  };
}

export function disposePermits(): void {
  seenAt.clear();
  permissionHints.clear();
  hintsRestored = false;
}
