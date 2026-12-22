// Google Antigravity source adapter (convert mode). T3 Code runs Antigravity as a provider but cannot import its
// history, so each conversation is converted into a Claude transcript (apply/claudeWriter.ts) and imported as a Claude
// thread that continues in Claude. Format, roots and rendering: docs/harnesses.md, "Antigravity (convert mode)".
//
// Read-only by construction: transcripts are read as text (never opened for writing, never re-timed), and the index
// database is read from a private copy (antigravityIndex.ts). Nothing under a root is ever created, changed or locked.
//
// Errors: HarnessSchemaError on index drift (availability `{drift}`, discovery error) and when no step of a transcript
// can be read (`read` throws it); SourceBusyError when a transcript changed while it was read; SessionActiveError when
// the conversation was updated within ACTIVE_WINDOW_MS. One unreadable conversation never hides the others.

import { rmSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CanonicalTranscript, DiscoveredSession, SessionFlag, SourceFile } from "../core/types.ts";
import { statSafe } from "../core/fsutil.ts";
import { pathKey, stateDir } from "../core/paths.ts";
import { isActive } from "../core/activity.ts";
import { mergeTranscripts, renderSteps, type AgStep, type Rendered } from "./antigravityFormat.ts";
import { readIndex, type IndexRow } from "./antigravityIndex.ts";
import { sweep } from "./sqliteCopy.ts";
import { clip } from "./flatten.ts";
import {
  HarnessSchemaError, SessionActiveError, SourceBusyError, type Availability, type Env, type SourceAdapter, type SourceNote,
} from "./types.ts";

/** A transcript larger than this is listed as `too-large` and never read. */
export const TRANSCRIPT_MAX_BYTES = 512 * 1024 * 1024;
const FULL = "transcript_full.jsonl";
const COMPACT = "transcript.jsonl";
const INDEX = "conversation_summaries.db";
const TITLE_MAX = 80;
const TEMP_PREFIX = "t3sm-antigravity-";

/** Every folder that may hold Antigravity data (each is read when it has `brain/`), de-duplicated, in this order. */
export function antigravityRoots(env: Env): string[] {
  const vars = env.env ?? process.env;
  const gemini = vars.GEMINI_HOME?.trim() ? vars.GEMINI_HOME.trim() : join(env.home, ".gemini");
  const extra = (vars.ANTIGRAVITY_DATA_DIR ?? "").split(",").map((p) => p.trim()).filter((p) => p !== "");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...["antigravity", "antigravity-cli", "antigravity-ide"].map((n) => join(gemini, n)), ...extra]) {
    const k = pathKey(p, env.platform);
    // T3 Code's own isolated Antigravity profile (under a `.t3` folder) and backup folders are never sources.
    if (seen.has(k) || /(?:^|\/)\.t3(?:\/|$)/i.test(k) || /-backup$/i.test(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

const logsDir = (root: string, id: string): string => join(root, "brain", id, ".system_generated", "logs");

/** `<root>/brain/<id>/.system_generated/logs/<file>` -> root and id. */
function locate(path: string): { root: string; id: string } {
  const idDir = dirname(dirname(dirname(path)));
  return { root: dirname(dirname(idDir)), id: basename(idDir) };
}

interface Files { full: SourceFile | null; compact: SourceFile | null }
const fileStats = async (root: string, id: string): Promise<Files> => ({
  full: await statSafe(join(logsDir(root, id), FULL)),
  compact: await statSafe(join(logsDir(root, id), COMPACT)),
});
const sameFiles = (a: Files, b: Files): boolean =>
  [[a.full, b.full], [a.compact, b.compact]].every(([x, y]) => (x === null) === (y === null) && (x === null || (x.size === y!.size && x.mtimeMs === y!.mtimeMs)));

interface Examined { steps: AgStep[]; rendered: Rendered; truncated: boolean; badLines: number; startedMs: number; updatedMs: number }

/** Both transcripts of a conversation, read and rendered; Busy when they changed while read. */
async function examine(root: string, id: string, files: Files, afterRead?: () => void | Promise<void>): Promise<Examined> {
  const text = async (f: SourceFile | null): Promise<string | null> => (f ? readFile(f.path, "utf8") : null);
  const full = await text(files.full);
  const compact = await text(files.compact);
  await afterRead?.();
  if (!sameFiles(files, await fileStats(root, id))) {
    throw new SourceBusyError(`antigravity conversation ${id} changed while it was read; deferred to the next run`);
  }
  const { steps, truncated, badLines } = mergeTranscripts(full, compact);
  const fileMs = [files.full, files.compact].flatMap((f) => (f ? [f.mtimeMs] : []));
  const rendered = renderSteps(steps, new Date(Math.min(...fileMs)).toISOString());
  const times = steps.map((s) => (s.createdAt ? Date.parse(s.createdAt) : NaN)).filter(Number.isFinite);
  return {
    steps, rendered, truncated, badLines,
    startedMs: times[0] ?? Math.min(...fileMs),
    updatedMs: Math.max(...fileMs, ...(times.length > 0 ? [times[times.length - 1]!] : [])),
  };
}

const firstPrompt = (r: Rendered): string | null => {
  const m = r.messages.find((x) => x.role === "user");
  return m ? clip(m.text.replace(/\s+/g, " ").trim(), TITLE_MAX) : null;
};

const indexMissing = (root: string): string =>
  `antigravity: ${join(root, INDEX)} could not be found; conversations there have no folder and are not imported`;

export interface AntigravityAdapter extends SourceAdapter {
  /** Problems met during the last `discover` (index drift, an unreadable file, unknown step types); never thrown. */
  lastErrors: { path: string; error: string }[];
  /** What the last `discover` could not bring, counted (encrypted, without transcript, cut, in two folders). */
  lastNotes: SourceNote[];
  availability(env: Env): Promise<Availability>;
  read(s: DiscoveredSession): Promise<CanonicalTranscript>;
}

export interface AntigravityAdapterOptions {
  /** Clock for read()'s active check (default Date.now). */
  now?: () => number;
  /** Where `read()` copies the index when no discovery ran in this process (default `<t3sm state>/cache/antigravity/tmp`). */
  tmpDir?: string;
  /** Test hook: called after the transcripts were read, before they are checked again. */
  afterRead?: () => void | Promise<void>;
}

export function createAntigravityAdapter(opts: AntigravityAdapterOptions = {}): AntigravityAdapter {
  const now = opts.now ?? Date.now;
  /** Index rows of each root, read once per run (pinned by discovery, else by the first read). */
  const pinned = new Map<string, Map<string, IndexRow> | null>();

  const tmpFor = (env: Env): string => join(env.stateDir, "cache", "antigravity", "tmp");
  /** A per-process OS temp folder for read-only envs: removed after discovery and at exit. */
  const readOnlyTmp = async (): Promise<string> => {
    await sweep(tmpdir(), new RegExp(`^${TEMP_PREFIX}(\\d+)-`));
    const d = join(tmpdir(), `${TEMP_PREFIX}${process.pid}-${randomBytes(6).toString("hex")}`);
    await mkdir(d, { recursive: true, mode: 0o700 });
    process.once("exit", () => { try { rmSync(d, { recursive: true, force: true }); } catch { /* swept next time */ } });
    return d;
  };
  /** Whether any conversation under the root has a transcript file. */
  const hasTranscripts = async (root: string): Promise<boolean> => {
    for (const e of await readdir(join(root, "brain"), { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      const f = await fileStats(root, e.name);
      if (f.full || f.compact) return true;
    }
    return false;
  };
  const hasBrain = async (root: string): Promise<boolean> => (await statSafe(join(root, "brain"))) !== null;
  /** The index of a root, or an error message (drift is a HarnessSchemaError, rethrown for availability). */
  const loadIndex = async (root: string, tmp: string): Promise<{ rows: Map<string, IndexRow> | null; error: string | null; drift: boolean }> => {
    try {
      return { rows: await readIndex(join(root, INDEX), tmp), error: null, drift: false };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { rows: null, error: indexMissing(root), drift: false };
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      return { rows: null, error: e instanceof HarnessSchemaError ? msg : `antigravity: ${join(root, INDEX)} could not be read (${msg}); conversations there have no folder and are not imported`, drift: e instanceof HarnessSchemaError };
    }
  };

  const adapter: AntigravityAdapter = {
    id: "antigravity",
    mode: "convert",
    lastErrors: [],
    lastNotes: [],
    async availability(env: Env): Promise<Availability> {
      const roots = [];
      for (const r of antigravityRoots(env)) if (await hasBrain(r)) roots.push(r);
      if (roots.length === 0) return "absent";
      const tmp = env.readOnly ? await readOnlyTmp() : tmpFor(env);
      try {
        for (const r of roots) {
          if (!(await hasTranscripts(r))) continue; // an old install: nothing readable, so no index needed
          const ix = await loadIndex(r, tmp);
          if (ix.drift) return { drift: ix.error! };
          if (ix.error) return { unreadable: ix.error };
        }
        return "ok";
      } finally {
        if (env.readOnly) await rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    },
    async isAvailable(env: Env): Promise<boolean> {
      // An unreadable index is not a reason to hide the conversations: discovery lists them (no folder) and reports
      // why. Only drift (and no data at all) makes the agent unavailable; doctor reads availability() itself.
      const v = await adapter.availability(env);
      return v === "ok" || (typeof v === "object" && "unreadable" in v);
    },
    async watchRoots(env: Env): Promise<string[]> {
      const out: string[] = [];
      for (const r of antigravityRoots(env)) if (await hasBrain(r)) out.push(join(r, "brain"));
      return out;
    },
    async *discover(env: Env): AsyncGenerator<DiscoveredSession> {
      adapter.lastErrors = [];
      adapter.lastNotes = [];
      const errors = adapter.lastErrors;
      let duplicates = 0;
      const keepOne = (s: DiscoveredSession): void => { if (keep(found, s)) duplicates++; };
      const tmp = env.readOnly ? await readOnlyTmp() : tmpFor(env);
      const found = new Map<string, DiscoveredSession>();
      const unknown = new Map<string, number>();
      let pbOnly = 0;
      let dbOnly = 0;
      let cut = 0;
      try {
        for (const root of antigravityRoots(env)) {
          if (!(await hasBrain(root))) continue;
          const ix = await loadIndex(root, tmp);
          pinned.set(pathKey(root, env.platform), ix.rows);
          const ids = new Set<string>();
          for (const e of await readdir(join(root, "brain"), { withFileTypes: true }).catch(() => [])) {
            if (!e.isDirectory()) continue;
            const files = await fileStats(root, e.name);
            if (!files.full && !files.compact) continue;
            ids.add(e.name);
            const file = files.full ?? files.compact!;
            const row = ix.rows?.get(e.name) ?? null;
            const flags: SessionFlag[] = [];
            const base = { harness: "antigravity" as const, accountId: null, nativeId: e.name, cwd: row?.cwd ?? null, corruptLines: 0, file: { ...file }, cwdOffsetBytes: 0 };
            if ((files.full?.size ?? 0) > TRANSCRIPT_MAX_BYTES || (files.compact?.size ?? 0) > TRANSCRIPT_MAX_BYTES) {
              const at = new Date(Math.max(files.full?.mtimeMs ?? 0, files.compact?.mtimeMs ?? 0)).toISOString();
              keepOne({ ...base, startedAt: null, updatedAt: at, messageCount: 0, flags: ["too-large"] });
              continue;
            }
            let x: Examined;
            try {
              x = await examine(root, e.name, files);
            } catch (err) {
              errors.push({ path: file.path, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
              continue;
            }
            if (x.steps.length === 0) {
              // No line has the shape of a step: Antigravity changed its format (never a silently missing conversation).
              if (x.badLines > 0) errors.push({ path: file.path, error: `HarnessSchemaError: antigravity: no step of conversation ${e.name} could be read (Antigravity changed its transcript format)` });
              continue; // else opened and left: nothing to convert
            }
            for (const [t, n] of x.rendered.unknownTypes) unknown.set(t, (unknown.get(t) ?? 0) + n);
            if (x.truncated) cut++;
            const subagent = row?.parent != null || (!x.steps.some((s) => s.type === "USER_INPUT") && x.steps[0]!.type === "SYSTEM_MESSAGE");
            if (x.badLines > 0) flags.push("corrupt-lines");
            if (subagent) flags.push("subagent");
            if (!base.cwd) flags.push("no-cwd");
            if (x.rendered.userPrompts === 0) flags.push("only-hidden");
            if (isActive(x.updatedMs, env.now())) flags.push("active");
            keepOne({
              ...base, startedAt: new Date(x.startedMs).toISOString(), updatedAt: new Date(x.updatedMs).toISOString(),
              messageCount: x.rendered.messages.length, flags, corruptLines: x.badLines,
            });
          }
          // The index matters only where there is something to convert (an old install has none).
          if (ix.error && (ids.size > 0 || ix.drift)) errors.push({ path: join(root, INDEX), error: ix.error });
          for (const name of await readdir(join(root, "conversations")).catch(() => [] as string[])) {
            const m = /^(.+)\.(pb|db)$/.exec(name);
            if (!m || ids.has(m[1]!)) continue;
            if (m[2] === "pb") pbOnly++;
            else dbOnly++;
          }
        }
      } finally {
        if (env.readOnly) await rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
      const notes: [SourceNote["key"], number][] = [["encrypted", pbOnly], ["noTranscript", dbOnly], ["cut", cut], ["duplicate", duplicates]];
      for (const [key, n] of notes) if (n > 0) adapter.lastNotes.push({ key, n });
      if (unknown.size > 0) {
        const n = [...unknown.values()].reduce((a, b) => a + b, 0);
        errors.push({ path: "antigravity", error: `antigravity: ${n} step(s) of unknown type (${[...unknown.keys()].sort().join(", ")}) are kept only as tool results or left out` });
      }
      for (const s of found.values()) yield s;
    },
    async read(s: DiscoveredSession): Promise<CanonicalTranscript> {
      const { root, id } = locate(s.file.path);
      const files = await fileStats(root, id);
      if (!files.full && !files.compact) throw Object.assign(new Error(`antigravity conversation ${id}: ${s.file.path} not found`), { code: "ENOENT" });
      if ((files.full?.size ?? 0) > TRANSCRIPT_MAX_BYTES || (files.compact?.size ?? 0) > TRANSCRIPT_MAX_BYTES) {
        throw new HarnessSchemaError("antigravity", `antigravity conversation ${id} is larger than ${TRANSCRIPT_MAX_BYTES} bytes and is not converted`);
      }
      const x = await examine(root, id, files, opts.afterRead);
      if (x.steps.length === 0) throw new HarnessSchemaError("antigravity", `antigravity: no step of conversation ${id} could be read (Antigravity changed its transcript format)`);
      const t = now();
      if (isActive(x.updatedMs, t)) throw new SessionActiveError(`antigravity conversation ${id} was updated ${Math.max(0, Math.round((t - x.updatedMs) / 1000))} s ago; it may be in use`);
      const key = pathKey(root);
      if (!pinned.has(key)) {
        const dir = opts.tmpDir ?? join(stateDir(process.env, homedir()), "cache", "antigravity", "tmp");
        pinned.set(key, await readIndex(join(root, INDEX), dir).catch((e: unknown) => {
          if (e instanceof HarnessSchemaError) throw e; // drift fails the session; a missing or busy index only costs the title
          return null;
        }));
      }
      const row = pinned.get(key)?.get(id) ?? null;
      return {
        harness: "antigravity", nativeId: id, cwd: s.cwd ?? row?.cwd ?? "", title: row?.title ?? firstPrompt(x.rendered),
        startedAt: new Date(x.startedMs).toISOString(), messages: x.rendered.messages,
        activity: { updatedAt: new Date(x.updatedMs).toISOString(), messageCount: x.rendered.messages.length },
      };
    },
  };
  return adapter;
}

/** One session per id: the most recently updated copy wins. True when `s` was a second copy. */
function keep(found: Map<string, DiscoveredSession>, s: DiscoveredSession): boolean {
  const old = found.get(s.nativeId);
  if (old && Date.parse(old.updatedAt) >= Date.parse(s.updatedAt)) return true;
  found.set(s.nativeId, s);
  return old !== undefined;
}

export const antigravityAdapter: AntigravityAdapter = createAntigravityAdapter();
