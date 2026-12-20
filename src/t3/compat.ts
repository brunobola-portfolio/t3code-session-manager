import { cliT } from "../i18n/cli.ts";
import type { Lang } from "../i18n/lang.ts";

/** T3 Code server versions t3sm was verified against (spikes S1..S6; source or live). */
export const TESTED_VERSIONS: readonly string[] = Object.freeze([
  "0.1.8-nightly.20261105.4218",
  "0.1.9-nightly.20261110.4465",
  "0.1.10-nightly.20261113.4630", // spike S6 + two real imports, 2026-11-14
  "0.1.12-nightly.20261122.5111", // live tests (apply, merge, organize with --ai-titles, S8), 2026-11-22
  "0.1.14-nightly.20261203.5651", // live tests (apply with import dates, merge, S7a, S8, S8b), 2026-12-03
  "0.1.14-nightly.20261205.5766", // live tests (apply, convert, merge, organize, S7a, S7b, S8, S8b, cloud), 2026-12-07
  "0.1.15-nightly.20261207.5851", // live tests (apply, convert, merge, organize, S7a, S7b, S8, S8b, cloud), 2026-12-07
  "0.1.17-nightly.20261215.6275", // live tests (apply, convert, merge, organize, worktree, S7a, S7b, S8, S8b, cloud), 2026-12-16
  "0.1.17-nightly.20261216.6339", // live tests (read-only, apply, merge, organize, worktree, follow-up), 2026-12-20
]);

export type Compat = "tested" | "same-minor" | "untested";

function majorMinor(v: string): string | null {
  const m = /^(\d+)\.(\d+)\.\d+/.exec(v) ?? /^(\d+)\.(\d+)$/.exec(v);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** exact tested -> "tested"; same major.minor as a tested version -> "same-minor"; anything else (or unparseable) -> "untested". */
export function checkCompat(version: string): Compat {
  if (TESTED_VERSIONS.includes(version)) return "tested";
  const mm = majorMinor(version);
  if (mm !== null && TESTED_VERSIONS.some((t) => majorMinor(t) === mm)) return "same-minor";
  return "untested";
}

/** `lang`: the language of the warning (default English). */
export interface CompatOptions { allowUntested: boolean; onNotice?: (line: string) => void; lang?: Lang }

/**
 * The one wording every command uses for a T3 Code version not in TESTED_VERSIONS. It holds for a command that only
 * reads too: such a command changes nothing, so there is nothing to undo.
 */
export function untestedNotice(version: string, lang: Lang = "en"): string {
  const v = version.replace(/[\r\n]/g, " ");
  return cliT(lang, "compat.untested", { version: v, tested: TESTED_VERSIONS.join(", ") });
}

/**
 * Whether `line` is the untested-version warning, in either language: the words between the version and the tested
 * list in each catalogue's wording. For a caller that says it in its own way (the guided set-up).
 */
export function isUntestedNotice(line: string): boolean {
  return (["en", "pt"] as const).some((lang) => {
    const middle = /\{version\}(.*?)\{tested\}/.exec(cliT(lang, "compat.untested", { version: "{version}", tested: "{tested}" }))?.[1];
    return middle !== undefined && middle !== "" && line.includes(middle);
  });
}

/**
 * Applies the gate (owner decision 2026-11-14: t3sm works with any T3 Code version). It never throws: a version in
 * TESTED_VERSIONS is silent; any other (same minor or not) emits one untested warning and proceeds, silent with
 * allowUntested. What protects an unknown version is strict response decoding (decode.ts), and the one thing that
 * still refuses is a server whose orchestration protocol is not 2 (checked in connectT3, T3Incompatible).
 */
export function compatGate(version: string, opts: CompatOptions): Compat {
  const c = checkCompat(version);
  if (c !== "tested" && !opts.allowUntested) opts.onNotice?.(untestedNotice(version, opts.lang));
  return c;
}

/**
 * Same gate for the organize commands and their undo, which connect with allowUntested so the connection stays quiet and
 * this speaks once (ruling R18; identical wording, so a command that runs both prints it once). Never throws.
 */
export function organizeGate(version: string, opts: CompatOptions): void {
  compatGate(version, opts);
}

/**
 * How a rehome copy follows its original when the original grows. Spike S5 (docs/spikes/S5-merge.md): T3 only continues a
 * thread from records it wrote; a merge imports a new revision and archives the old thread (proven). "refresh" (append in
 * place) is right only if S7a/S7b show the same thread growing: see docs/spikes/S7-followup-and-backdate.md. S7a did on
 * 0.1.14-nightly.20261203 (`grew-same-thread`), but not on 0.1.10, so "revision" stays: it works on both.
 */
export const FOLLOW_MODE: "refresh" | "revision" = "revision";

/**
 * Whether `thread.settle` honours an optional `settledAt` (spike S8, docs/spikes/S7-followup-and-backdate.md).
 * Measured live on 2026-11-16 (T3 Code 0.1.10-nightly.20261113) 2026-11-22 (0.1.12-nightly.20261122) and 2026-12-03 (0.1.14-nightly.20261203): `honoured`, the stored `settledAt` equals the one sent.
 */
export const SETTLE_BACKDATE = true;
