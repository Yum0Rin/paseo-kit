export type AttentionStatus = "unseen" | "seen" | "cleared";

export type AttentionObservation = {
  agentId: string;
  active: boolean;
  turnId?: string;
  reason?: string;
  timestamp?: string;
  title?: string;
  provider?: string;
};

export type AttentionState = {
  agentId: string;
  key: string;
  status: AttentionStatus;
  active: boolean;
  turnId?: string;
  reason?: string;
  title?: string;
  provider?: string;
  enteredAt: string;
  seenAt?: string;
  clearedAt?: string;
  updatedAt: string;
};

export function attentionKeyOf(input: {
  active?: boolean;
  turnId?: string | null;
  reason?: string | null;
  timestamp?: string | null;
}): string {
  if (!input.active && !input.reason) return "";
  return [input.turnId || "no-turn", input.reason || "attention", input.timestamp || "no-timestamp"].join(":");
}

export function reduceAttention(
  previous: AttentionState | undefined,
  observation: AttentionObservation,
  now = new Date().toISOString(),
): { state: AttentionState | null; transition: "entered" | "seen" | "cleared" | "unchanged" } {
  const key = attentionKeyOf(observation);
  if (!key) {
    if (!previous || previous.status === "cleared") return { state: previous ?? null, transition: "unchanged" };
    return {
      state: { ...previous, active: false, status: "cleared", clearedAt: now, updatedAt: now },
      transition: "cleared",
    };
  }
  if (previous?.key === key) {
    const title = observation.title || previous.title;
    const provider = observation.provider || previous.provider;
    if (title === previous.title && provider === previous.provider) {
      return { state: previous, transition: "unchanged" };
    }
    return { state: { ...previous, title, provider, updatedAt: now }, transition: "unchanged" };
  }
  return {
    state: {
      agentId: observation.agentId,
      key,
      status: "unseen",
      active: true,
      turnId: observation.turnId,
      reason: observation.reason,
      title: observation.title,
      provider: observation.provider,
      enteredAt: now,
      updatedAt: now,
    },
    transition: "entered",
  };
}

export function markAttentionSeen(previous: AttentionState, expectedKey: string, now = new Date().toISOString()): AttentionState | null {
  if (previous.key !== expectedKey || previous.status !== "unseen") return null;
  return { ...previous, status: "seen", seenAt: now, updatedAt: now };
}
