export interface QuotaState {
  codebuddy: boolean | null;
  workbuddy: boolean | null;
  workbuddyHasAny: boolean | null;
  detail: Record<string, string>;
  config: Record<string, unknown>;
}
export function readQuotaState(): QuotaState;
export function ensureRoutingConfig(): Record<string, unknown>;
export const ROUTING_CONFIG: string;
export const DEFAULT_QUOTA_FALLBACK: Record<string, unknown>;
