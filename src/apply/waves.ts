// Wave packing for the importer (docs/spikes/S2-import.md §5). Pure: no I/O.
//
// Every import item goes through a wave, oldest ORIGINAL mtime first across all projects. A wave is the next
// contiguous slice of that global order, so every item of a wave is at least as new as every item of earlier waves.
// T3 Code dates an imported thread (updatedAt, settledAt: what its settled shelf shows and sorts by) with the file's
// mtime at import time (S2 §2.8). bumpTargets keeps a file's own time whenever T3 takes it as it is, so the thread
// shows when the conversation really happened; only older files move, to just below a 20-day floor, in order. A
// file retried after a failed attempt goes just before now instead, where T3's scanner reads it first.

import type { Config, PlanItem } from "../core/types.ts";
import { pathKey } from "../core/paths.ts";

/** 64 MiB per-source metadata budget in T3's scanner minus an 8 MiB margin (S2 §4/§5); the importer adds the wave's parked cost. */
export const WAVE_COST_CAP = 56 * 1024 * 1024;
/** Hard maximum of bumped files per project per wave (S2 §5). */
export const HARD_FILES_PER_PROJECT = 90;
/** Most files one wave moves: the moved ones get i ms offsets just below the date floor. */
export const MAX_WAVE_FILES = 1000;
/**
 * A file no older than this keeps its own mtime on import; an older one is moved to just below it. Ten days inside
 * T3 Code's 30-day window (a wave never runs that long: the clock guard stops it after 30 minutes), and the same floor
 * as the files t3sm writes (materialize.ts WRITTEN_MAX_AGE_MS), so a crash never leaves a file nearer Claude Code's
 * 30-day cleanup than t3sm's own files are.
 */
export const IMPORT_DATE_FLOOR_MS = 20 * 86_400_000;

export interface Wave { projects: { projectRoot: string; items: PlanItem[] }[] }

export interface BuildOptions {
  platform?: NodeJS.Platform;
  maxCost?: number;
}

/** A project root's identity (core pathKey). */
export function rootKey(root: string, platform: NodeJS.Platform = process.platform): string {
  return pathKey(root, platform);
}

export function itemRoot(i: PlanItem): string {
  return i.action.kind === "skip" ? "" : i.action.projectRoot;
}

/** Ascending original mtime, then path: the global wave order. */
export function byOriginalMtime(a: PlanItem, b: PlanItem): number {
  const d = a.session.file.mtimeMs - b.session.file.mtimeMs;
  if (d !== 0) return d;
  const pa = a.session.file.path, pb = b.session.file.path;
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}

/**
 * Files of one project per wave: min(filesPerProject, 90), at least 1.
 *
 * S2 §5 derives the capacity as min(filesPerProject, 90, 100 - R), R = the project's not-yet-imported in-window
 * transcripts outside the wave. T3 spends its 100-per-call cap in mtime-DESCENDING order, so only transcripts newer
 * than the wave's bump base (now - 2 s) can take a slot ahead of the bumped files. With parking (every other
 * not-imported, in-window transcript of the wave's projects is moved to now + 7 days for the wave, where T3 skips it;
 * a project with one in use is held instead), what
 * remains in the window is older than the bump base (active files are >= 2 s old in practice; skipped and
 * already-imported transcripts are older still), so R = 0 here. The hard max 90 keeps 10 slots of slack for files
 * written within the last 2 s.
 */
export function projectCapacity(filesPerProject: number): number {
  return Math.max(1, Math.min(filesPerProject, HARD_FILES_PER_PROJECT));
}

/** All items of a wave in ascending original mtime (the bump order). */
export function waveItems(w: Wave): PlanItem[] {
  return w.projects.flatMap((p) => p.items).sort(byOriginalMtime);
}

/**
 * Greedy packing of the global ascending order: a new wave starts when the next item would exceed projectsPerWave
 * projects, its project's capacity, MAX_WAVE_FILES, or the cost cap. An item that alone exceeds the cost cap gets a
 * wave of its own (T3 can still try it; it fails visibly instead of blocking the run). Deterministic.
 */
export function buildWaves(items: PlanItem[], batch: Config["batch"], cost: (item: PlanItem) => number, opts: BuildOptions = {}): Wave[] {
  const platform = opts.platform ?? process.platform;
  const maxCost = opts.maxCost ?? WAVE_COST_CAP;
  const sorted = [...items].sort(byOriginalMtime);
  const waves: Wave[] = [];
  let cur: { wave: Wave; byKey: Map<string, { projectRoot: string; items: PlanItem[] }>; cost: number; n: number } | null = null;
  for (const it of sorted) {
    const key = rootKey(itemRoot(it), platform);
    const c = Math.max(0, cost(it));
    const cap = projectCapacity(batch.filesPerProject);
    const fits = cur !== null && (() => {
      const p = cur.byKey.get(key);
      if (!p && cur.byKey.size >= batch.projectsPerWave) return false;
      if (p && p.items.length >= cap) return false;
      if (cur.n >= MAX_WAVE_FILES) return false;
      return cur.cost + c <= maxCost;
    })();
    if (!fits) {
      cur = { wave: { projects: [] }, byKey: new Map(), cost: 0, n: 0 };
      waves.push(cur.wave);
    }
    let p = cur!.byKey.get(key);
    if (!p) {
      p = { projectRoot: itemRoot(it), items: [] };
      cur!.byKey.set(key, p);
      cur!.wave.projects.push(p);
    }
    p.items.push(it);
    cur!.cost += c;
    cur!.n++;
  }
  return waves;
}

/** A retried file's target sits this far below "now" (it must not read as a file written under the wave). */
export const RETRY_LEAD_MS = 2000;

/**
 * The mtime each ready file gets for its import, by position: its own when it lies in [now - floor, now) (the
 * thread is then dated by the conversation), else the floor minus k ms, the oldest original lowest, so every moved
 * file sits below every kept one and keeps the original order.
 *
 * `retry[i]`: the file was not imported on an earlier attempt. T3 reads transcript headers newest first within a
 * 64 MiB budget (S2 §4), so a file far down the order can go unread on a busy machine. A retried file goes just
 * before now, the newest of the scan and read first (the thread then shows the import day), in original order.
 * Throws unless every target is before now.
 */
export function bumpTargets(originals: readonly number[], now: number, retry: readonly boolean[] = []): number[] {
  const floor = Math.floor(now) - IMPORT_DATE_FLOOR_MS;
  const keeps = (o: number): boolean => Number.isFinite(o) && o >= floor && o < now;
  const order = (a: { o: number; i: number }, b: { o: number; i: number }): number => (a.o - b.o) || (a.i - b.i);
  const indexed = originals.map((o, i) => ({ o, i }));
  const retried = indexed.filter(({ i }) => retry[i] === true).sort(order);
  const moved = indexed.filter(({ o, i }) => retry[i] !== true && !keeps(o)).sort(order);
  const out = originals.map((o) => (keeps(o) ? o : NaN));
  moved.forEach(({ i }, k) => { out[i] = floor - moved.length + k; });
  const top = Math.floor(now) - RETRY_LEAD_MS;
  retried.forEach(({ i }, k) => { out[i] = top - retried.length + 1 + k; });
  if (out.some((t) => !(t < now))) throw new Error("internal: a bump target must lie before now");
  return out;
}
