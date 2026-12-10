import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendEvent, workflowRoot } from "./store";
import {
  markAttentionSeen,
  reduceAttention,
  type AttentionObservation,
  type AttentionState,
} from "../shared/attention";

type AttentionFile = { version: 1; agents: Record<string, AttentionState> };

export type AttentionStore = {
  observe(observation: AttentionObservation): { attention: AttentionState | null; shouldNotify: boolean };
  seen(agentId: string, key: string): { ok: boolean; message: string; attention: AttentionState | null };
  get(agentId: string): AttentionState | null;
  listActive(): AttentionState[];
};

export function createAttentionStore(filePath: string): AttentionStore {
  let agents: Record<string, AttentionState> = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AttentionFile>;
      if (parsed.version === 1 && parsed.agents && typeof parsed.agents === "object") agents = parsed.agents;
    } catch {
      agents = {};
    }
  }

  function persist() {
    mkdirSync(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, agents } satisfies AttentionFile, null, 2)}\n`, "utf8");
    renameSync(temp, filePath);
  }

  function observe(observation: AttentionObservation) {
    const normalized = observation.active
      ? observation
      : { ...observation, turnId: undefined, reason: undefined, timestamp: undefined };
    const previous = agents[normalized.agentId];
    const reduced = reduceAttention(previous, normalized);
    if (!reduced.state) return { attention: null, shouldNotify: false };
    if (reduced.state !== previous) {
      agents[normalized.agentId] = reduced.state;
      persist();
      if (reduced.transition !== "unchanged") {
        appendEvent(
          `attention.${reduced.transition}`,
          {
            agentId: normalized.agentId,
            key: reduced.state.key,
            status: reduced.state.status,
            reason: reduced.state.reason,
            title: reduced.state.title,
          },
          `agent:${normalized.agentId}`,
        );
      }
    }
    return { attention: reduced.state, shouldNotify: reduced.transition === "entered" };
  }

  return {
    observe,
    seen(agentId, key) {
      const previous = agents[agentId];
      if (!previous) return { ok: false, message: "还没有这条待办记录", attention: null };
      if (previous.key !== key) return { ok: false, message: "待办已变化，请刷新后再确认", attention: previous };
      if (previous.status === "seen") return { ok: true, message: "这条待办已经标记为已见", attention: previous };
      if (previous.status === "cleared") return { ok: false, message: "这条待办已经解除", attention: previous };
      const next = markAttentionSeen(previous, key);
      if (!next) return { ok: false, message: "当前状态不能标记为已见", attention: previous };
      agents[agentId] = next;
      persist();
      appendEvent("attention.seen", { agentId, key, status: next.status }, `agent:${agentId}`);
      return { ok: true, message: "已标记为已见；待办本身仍需处理", attention: next };
    },
    get(agentId) {
      return agents[agentId] ?? null;
    },
    listActive() {
      return Object.values(agents).filter(state => state.active && state.status !== "cleared");
    },
  };
}

const attentionStore = createAttentionStore(join(workflowRoot, "attention.json"));

export function observeAttention(observation: AttentionObservation) {
  return attentionStore.observe(observation);
}

export function seenAttention(agentId: string, key: string) {
  return attentionStore.seen(agentId, key);
}

export function getAttention(agentId: string) {
  return attentionStore.get(agentId);
}

export function listActiveAttention() {
  return attentionStore.listActive();
}

export function observeAgentAttention(agent: {
  id: string;
  title?: string | null;
  provider?: string;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  activeTurn?: { turnId?: string } | null;
}) {
  const active = Boolean(agent.requiresAttention || agent.attentionReason);
  return observeAttention({
    agentId: agent.id,
    active,
    turnId: active ? agent.activeTurn?.turnId : undefined,
    reason: active ? agent.attentionReason ?? undefined : undefined,
    timestamp: active ? agent.attentionTimestamp ?? undefined : undefined,
    title: agent.title ?? undefined,
    provider: agent.provider,
  }).attention;
}
