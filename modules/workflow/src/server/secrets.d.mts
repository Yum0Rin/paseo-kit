export const secretsPath: string;
export function readSecrets(force?: boolean): Record<string, string>;
export function secret(name: string): string | undefined;
