import type { DiscoveredSession, HarnessId } from "../core/types.ts";
import { uuidV5 } from "../core/uuid.ts";
import { antigravityAdapter } from "./antigravity.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { opencodeAdapter } from "./opencode.ts";
import { piAdapter } from "./pi.ts";
import type { SourceAdapter } from "./types.ts";

/** Every source adapter, in report order: the native ones, then the converted ones. */
export function allAdapters(): SourceAdapter[] {
  return [claudeAdapter, codexAdapter, piAdapter, opencodeAdapter, antigravityAdapter];
}

/**
 * The agents whose new files T3 Code's importer could see during an import wave (`rediscover`): the native ones other
 * than Claude (Claude's transcripts are listed from the instance homes). Converted agents are never exposed to it.
 */
export function rediscoverAdapters(list: readonly SourceAdapter[] = allAdapters()): SourceAdapter[] {
  return list.filter((a) => a.mode === "native" && a.id !== "claude");
}

/**
 * The harness's sessions are converted into Claude transcripts by t3sm (its adapter's `mode` is "convert"); T3 Code
 * never reads them itself. The single source of truth for planner and apply.
 */
export function isConvertHarness(id: HarnessId): boolean {
  return allAdapters().some((a) => a.id === id && a.mode === "convert");
}

/**
 * Whether this session goes through conversion: its own `mode` when it carries one (Codex compressed rollouts are
 * converted while plain ones are native), else its adapter's. Planner, apply and the importer decide per session.
 */
export function isConvertSession(s: Pick<DiscoveredSession, "harness" | "mode">, isConvert: (h: HarnessId) => boolean = isConvertHarness): boolean {
  return s.mode !== undefined ? s.mode === "convert" : isConvert(s.harness);
}

/**
 * Every id one session of `harness` can have in T3 Code: its native id (T3 imports the file itself, or the session was
 * started inside T3) and/or the uuid of its converted Claude transcript (`uuidV5("<harness>:<nativeId>")`). A
 * convert-mode harness has only the uuid; a native one without a reader only the native id; a native harness that also
 * converts some sessions (Codex: compressed rollouts) has both, and they are ONE session: a thread under either form
 * means it is already in T3. Order: native id first, then the converted id, then the ids `t3sm recover` gives one
 * brought back after a rollback (`againUuids`).
 */
export function sessionForms(harness: HarnessId, nativeId: string): string[] {
  const a = allAdapters().find((x) => x.id === harness);
  if (!a) return [nativeId];
  const converted = (): string[] => [uuidV5(`${harness}:${nativeId}`), ...againUuids(harness, nativeId)];
  if (a.mode === "convert") return converted();
  return typeof a.read === "function" ? [nativeId, ...converted()] : [nativeId];
}

/** How many times one conversation can be brought back after its conversion was undone. */
export const AGAIN_MAX = 8;

/**
 * The ids a converted session takes when `t3sm recover` brings it back after a rollback, in order. T3 Code keeps the
 * undone thread (archived) under the first id and never imports into it again.
 */
export function againUuids(harness: HarnessId, nativeId: string): string[] {
  return Array.from({ length: AGAIN_MAX }, (_, i) => uuidV5(`${harness}:${nativeId}:again-${i + 1}`));
}

/**
 * The session ids T3 holds a thread for, under any instance: `import:<instance>:<id>` thread ids, native refs, and the
 * sessions t3sm remembers a listed thread naming (`sessionIds`, set by heldThreads only).
 */
export function sessionIdsInT3(threads: { id: string; nativeSessionId?: string | null; sessionIds?: readonly string[] }[]): Set<string> {
  const out = new Set<string>();
  for (const t of threads) {
    const m = /^import:[^:]+:(.+)$/.exec(t.id);
    if (m) out.add(m[1]!);
    if (t.nativeSessionId) out.add(t.nativeSessionId);
    for (const id of t.sessionIds ?? []) out.add(id);
  }
  return out;
}

/** The forms of `s` other than the one this item imports (`own`): a thread under one of them means it is in T3. */
export function otherForms(s: Pick<DiscoveredSession, "harness" | "nativeId">, own: string): string[] {
  return sessionForms(s.harness, s.nativeId).filter((f) => f !== own);
}

/**
 * The harness has sessions t3sm converts (its adapter can `read` them): OpenCode, Antigravity, and Codex for compressed rollouts.
 * Provenance checks use this: a converted transcript or journaled conversion of such a harness is t3sm's own.
 */
export function hasConverter(id: HarnessId): boolean {
  return allAdapters().some((a) => a.id === id && typeof a.read === "function");
}
