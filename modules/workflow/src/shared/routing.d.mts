export interface Routing {
  provider: string;
  model: string;
  tier: "T0" | "T1" | "T2";
  mode: string;
  reason: string;
  signals: string[];
  balanceStale: boolean;
}

export function routeTask(
  input?: { title?: string; goal?: string },
  availableT1?: Set<string> | null,
  quota?: { codebuddy?: boolean | null; workbuddy?: boolean | null; config?: Record<string, unknown> } | null,
  health?: { isOpen(provider: string, model: string): boolean; note?(provider: string, model: string): string | null } | null,
): Routing;
export const MODE_BY_PROVIDER: Record<string, string>;
