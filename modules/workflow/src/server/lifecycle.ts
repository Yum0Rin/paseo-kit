export interface LifecycleToken {
  readonly agentId: string;
  readonly generation: number;
  readonly turnId: string | null;
  isCurrent(): boolean;
}

export class LifecycleGate {
  private sequence = 0;
  private epoch = 0;
  private readonly agents = new Map<string, { generation: number; turnId: string | null; invalidated: boolean }>();

  private token(agentId: string): LifecycleToken {
    const state = this.agents.get(agentId)!;
    const epoch = this.epoch;
    return {
      agentId,
      generation: state.generation,
      turnId: state.turnId,
      isCurrent: () => {
        const current = this.agents.get(agentId);
        return !state.invalidated && this.epoch === epoch && current === state;
      },
    };
  }

  startTurn(agentId: string, turnId: string | null): LifecycleToken {
    const previous = this.agents.get(agentId);
    if (previous && !previous.invalidated && turnId && previous.turnId === turnId) return this.token(agentId);
    const state = { generation: ++this.sequence, turnId, invalidated: false };
    this.agents.set(agentId, state);
    return this.token(agentId);
  }

  private staleToken(agentId: string, turnId: string | null): LifecycleToken {
    return { agentId, generation: -1, turnId, isCurrent: () => false };
  }

  tokenForTurn(agentId: string, turnId: string | null): LifecycleToken {
    const previous = this.agents.get(agentId);
    if (previous?.invalidated) return this.staleToken(agentId, turnId);
    if (previous && turnId && previous.turnId && previous.turnId !== turnId) {
      return this.staleToken(agentId, turnId);
    }
    return this.startTurn(agentId, turnId);
  }

  current(agentId: string): LifecycleToken | null {
    const state = this.agents.get(agentId);
    return state ? this.token(agentId) : null;
  }

  invalidate(agentId: string): void {
    const previous = this.agents.get(agentId);
    this.agents.set(agentId, {
      generation: previous ? previous.generation + 1 : ++this.sequence,
      turnId: previous?.turnId ?? null,
      invalidated: true,
    });
  }

  invalidateAll(): void {
    this.epoch++;
    this.agents.clear();
  }
}
