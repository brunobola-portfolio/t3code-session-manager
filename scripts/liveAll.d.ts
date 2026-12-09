// Types for scripts/liveAll.js (imported by test/scripts/liveAll.test.ts).

export const DEFAULT_TIMEOUT_MS: number;
export const SLOW_TIMEOUT_MS: number;
export interface LiveFile { name: string; timeoutMs: number }
export function refusal(platform: string, env: Record<string, string | undefined>): string | null;
export function liveFiles(names: readonly string[], only?: readonly string[]): LiveFile[];
export function childEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
export function compatLine(version: string, passed: readonly string[], date: Date, tested: readonly string[]): string | null;
