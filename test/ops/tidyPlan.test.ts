// The prune planner for old run folders (spec 2026-12-06, part 3.1): pure, read-only. A folder goes only when it is
// run-shaped, holds only t3sm's own files, is older than 30 days by its id, is not among the 20 newest, is not the plan
// `latestPlan` reads nor the newest folder with a plan.json, and no journal entry or unreadable journal line holds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "../tempDir.ts";
import { MB, type SizeEntry, type SizeFs } from "../../src/core/stateSize.ts";
import { isActive } from "../../src/core/activity.ts";
import { isRunFolderName, runIdTime, type RunFolder, type RunsInventory } from "../../src/ops/runFolders.ts";
import {
  JOURNAL_ITEM_BYTES, RUNS_KEEP_DAYS, RUNS_KEEP_NEWEST, STATE_ITEM_BYTES, T3_SESSIONS_WARN_BYTES, foldIsWorth, inspectDisk,
  planRunsPrune, readJournalText, runsHeldByJournal, tidyGains, type DiskReport, type RunsPrunePlan,
} from "../../src/ops/tidyPlan.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const DAY = 86_400_000;
const PLATFORM: NodeJS.Platform = "win32";

/** A run id `days` days before NOW, with a distinct 4-hex suffix. */
function idAgo(days: number, k = 0): string {
  const d = new Date(NOW - days * DAY);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${k.toString(16).padStart(4, "0")}`;
}

const own = (name: string, bytes = 10, hasPlan = false, newestMtimeMs: number | null = null): RunFolder => ({ name, bytes, hasPlan, kind: "own", newestMtimeMs });
const inv = (folders: RunFolder[], others = 0): RunsInventory => ({ runsDir: "ok", folders, others });

/** 25 own folders 40..64 days old (index i is 40 + i days old, i + 1 bytes). */
function twentyFive(): RunFolder[] {
  return Array.from({ length: 25 }, (_, i) => own(idAgo(40 + i, i), i + 1));
}

function plan(folders: RunFolder[], o: { latest?: string | null; journal?: string | null; runsDir?: RunsInventory["runsDir"] } = {}): RunsPrunePlan {
  const p = planRunsPrune({
    inventory: { ...inv(folders), runsDir: o.runsDir ?? "ok" },
    latestPlanFolder: o.latest ?? null,
    journalText: o.journal === undefined ? "" : o.journal,
    now: NOW,
    platform: PLATFORM,
  });
  if (p.skipped === null) {
    const kept = Object.values(p.kept).reduce((a, b) => a + b, 0);
    assert.equal(p.remove.length + kept, folders.length, "every folder is removed or kept once");
  }
  return p;
}

const names = (p: RunsPrunePlan): string[] => p.remove.map((r) => r.name);
const ZERO_KEPT = { young: 0, active: 0, newest: 0, plan: 0, journal: 0, foreign: 0, link: 0 };
const line = (o: unknown): string => JSON.stringify(o) + "\n";
const bump = (runId: string, path = "C:/work/demo/a.jsonl"): string => line({ t: "mtime-bump", runId, files: [{ path, atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 }] });
const restore = (runId: string, path = "C:/work/demo/a.jsonl"): string => line({ t: "mtime-restore", runId, paths: [path] });
const start = (runId: string, command: string): string => line({ t: "run-start", runId, at: "2026-10-01T00:00:00.000Z", command });
const end = (runId: string): string => line({ t: "run-end", runId, at: "2026-10-01T00:00:01.000Z", status: "ok" });

test("the limits", () => {
  assert.equal(RUNS_KEEP_DAYS, 30);
  assert.equal(RUNS_KEEP_NEWEST, 20);
});

test("25 own folders 40-64 days old: the 5 oldest go, oldest first, bytes their sum", () => {
  const f = twentyFive();
  const p = plan(f);
  assert.deepEqual(names(p), [f[24]!.name, f[23]!.name, f[22]!.name, f[21]!.name, f[20]!.name]);
  assert.deepEqual(p.remove.map((r) => r.bytes), [25, 24, 23, 22, 21]);
  assert.equal(p.bytes, 25 + 24 + 23 + 22 + 21);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 20 });
  assert.equal(p.skipped, null);
});

test("the input order does not matter: newest by name, remove oldest first", () => {
  const f = twentyFive();
  const p = plan([...f].reverse().sort((a, b) => (a.bytes % 3) - (b.bytes % 3)));
  assert.deepEqual(names(p), [f[24]!.name, f[23]!.name, f[22]!.name, f[21]!.name, f[20]!.name]);
});

test("19 folders all 100 days old: nothing goes", () => {
  const f = Array.from({ length: 19 }, (_, i) => own(idAgo(100, i)));
  const p = plan(f);
  assert.deepEqual(p.remove, []);
  assert.equal(p.bytes, 0);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 19 });
});

test("the oldest folder is the only one with a plan.json: kept", () => {
  const f = twentyFive();
  f[24] = own(f[24]!.name, 25, true);
  const p = plan(f);
  assert.deepEqual(names(p), [f[23]!.name, f[22]!.name, f[21]!.name, f[20]!.name]);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 20, plan: 1 });
});

test("only the newest folder with a plan.json is kept for it, not every one", () => {
  const f = twentyFive();
  f[24] = own(f[24]!.name, 25, true);
  f[22] = own(f[22]!.name, 23, true);
  const p = plan(f);
  assert.deepEqual(names(p), [f[24]!.name, f[23]!.name, f[21]!.name, f[20]!.name]);
  assert.equal(p.kept.plan, 1);
});

test("the folder latestPlan reads is kept, even when old", () => {
  const f = twentyFive();
  const p = plan(f, { latest: f[22]!.name });
  assert.deepEqual(names(p), [f[24]!.name, f[23]!.name, f[21]!.name, f[20]!.name]);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 20, plan: 1 });
});

test("a folder dated in the future (2027) or under 30 days old is young", () => {
  const f = twentyFive().slice(0, 23);
  f.push(own("20270115-080000-0f0f"), own(idAgo(10, 0xfe)), own(idAgo(30, 0xfd)));
  const p = plan(f);
  // 26 folders: the three young are among the 20 newest names, so young 3 and newest 17; the 6 oldest go.
  assert.deepEqual(p.kept, { ...ZERO_KEPT, young: 3, newest: 17 });
  assert.equal(p.remove.length, 6);
  assert.ok(!names(p).includes("20270115-080000-0f0f"));
});

test("exactly 30 days old is young; a second more is not", () => {
  const f = twentyFive();
  const thirty = new Date(NOW - 30 * DAY);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  const stamp = (d: Date): string => `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  // Push 20 newer folders in front so these two fall outside the newest 20.
  const young = Array.from({ length: 20 }, (_, i) => own(idAgo(1, 0x100 + i)));
  const atThirty = own(`${stamp(thirty)}-aaaa`);
  const past = own(`${stamp(new Date(thirty.getTime() - 1000))}-bbbb`);
  const r = plan([...young, atThirty, past, ...f.slice(20)]);
  assert.ok(!names(r).includes(atThirty.name));
  assert.ok(names(r).includes(past.name));
});

test("foreign and link old folders are kept with their reason", () => {
  const f = twentyFive();
  f[24] = { ...f[24]!, kind: "foreign" };
  f[23] = { ...f[23]!, kind: "link", bytes: 0 };
  const p = plan(f);
  assert.deepEqual(names(p), [f[22]!.name, f[21]!.name, f[20]!.name]);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 20, foreign: 1, link: 1 });
});

test("an old id whose folder has a file written in the last 10 minutes is kept as active (a clock set back)", () => {
  const f = twentyFive();
  const MIN = 60_000;
  f[24] = own(f[24]!.name, 25, false, NOW - 5 * MIN); // written 5 minutes ago under an id 64 days old
  f[23] = own(f[23]!.name, 24, false, NOW - 11 * MIN); // 11 minutes: no longer active
  f[22] = own(f[22]!.name, 23, false, NOW + 3_600_000); // a future file time counts as active
  f[21] = own(f[21]!.name, 22, false, NOW - 10 * MIN); // exactly 10 minutes: not active (isActive)
  const p = plan(f);
  assert.deepEqual(names(p), [f[23]!.name, f[21]!.name, f[20]!.name]);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, active: 2, newest: 20 });
  assert.equal(p.bytes, 24 + 22 + 21);
});

test("active counts after young and before newest, plan and journal", () => {
  const MIN = 60_000;
  const young = own(idAgo(1, 1), 1, true, NOW - MIN);
  const f = [...twentyFive(), young];
  const oldPlan = f[24]!.name;
  f[24] = own(oldPlan, 25, true, NOW - MIN); // also the newest plan and held by the journal: counted once, as active
  const p = plan(f, { latest: oldPlan, journal: bump(oldPlan) });
  assert.deepEqual(p.kept, { ...ZERO_KEPT, young: 1, active: 1, newest: 19 });
  assert.equal(p.remove.length, 5);
});

test("each kept folder counts once, under the first reason: young before newest before plan", () => {
  const young = own(idAgo(1, 1), 1, true);
  const p = plan([young], { latest: young.name, journal: bump(young.name) });
  assert.deepEqual(p.kept, { ...ZERO_KEPT, young: 1 });
  const old = { ...own(idAgo(100, 1), 1, true), kind: "foreign" as const };
  assert.deepEqual(plan([old], { latest: old.name, journal: bump(old.name) }).kept, { ...ZERO_KEPT, newest: 1 });
  const f = twentyFive();
  f[24] = { ...f[24]!, hasPlan: true, kind: "foreign" };
  assert.deepEqual(plan(f, { journal: bump(f[24]!.name) }).kept, { ...ZERO_KEPT, newest: 20, plan: 1 });
  f[24] = { ...f[24]!, hasPlan: false };
  assert.deepEqual(plan(f, { journal: bump(f[24]!.name) }).kept, { ...ZERO_KEPT, newest: 20, journal: 1 });
});

test("a run with an mtime-bump and no mtime-restore keeps its folder; with the restore it goes", () => {
  const f = twentyFive();
  const x = f[22]!.name;
  const held = plan(f, { journal: start(x, "sync " + x) + bump(x) });
  assert.ok(!names(held).includes(x));
  assert.deepEqual(held.kept, { ...ZERO_KEPT, newest: 20, journal: 1 });
  const done = plan(f, { journal: start(x, "sync " + x) + bump(x) + restore(x) + end(x) });
  assert.ok(names(done).includes(x));
  assert.equal(done.kept.journal, 0);
});

test("a restore names the path in another spelling on win32: still restored", () => {
  const f = twentyFive();
  const x = f[22]!.name;
  const p = plan(f, { journal: bump(x, "C:/work/demo/A.jsonl") + restore(x, "c:\\work\\demo\\a.jsonl") });
  assert.ok(names(p).includes(x));
});

test("a malformed bump or restore keeps its run's folder", () => {
  const f = twentyFive();
  const x = f[22]!.name;
  const y = f[21]!.name;
  const z = f[20]!.name;
  const journal =
    line({ t: "mtime-bump", runId: x, files: "nope" }) +
    line({ t: "mtime-bump", runId: y, files: [{ path: "C:/work/demo/b.jsonl", atimeMs: 1, mtimeMs: 2 }, { path: "" }] }) +
    restore(y, "C:/work/demo/b.jsonl") +
    line({ t: "mtime-restore", runId: z, paths: ["C:/work/demo/c.jsonl", 3] });
  const p = plan(f, { journal });
  assert.deepEqual(names(p), [f[24]!.name, f[23]!.name]);
  assert.equal(p.kept.journal, 3);
});

test("a cut middle line naming a run keeps it", () => {
  const f = twentyFive();
  const x = f[22]!.name;
  const other = f[23]!.name;
  const journal = start(other, "sync " + other) + `{"t":"mtime-bump","runId":"${x}","files":[{"pa\n` + end(other);
  const p = plan(f, { journal });
  assert.ok(!names(p).includes(x));
  assert.ok(names(p).includes(other), "only the run the line names");
});

test("a cut line with no run id keeps the run of the nearest readable entry before it", () => {
  const f = twentyFive();
  const x = f[22]!.name;
  const y = f[23]!.name;
  const journal = start(y, "sync " + y) + end(y) + start(x, "sync " + x) + bump(x) + restore(x) + `{"t":"mtime-bu\n` + start(f[24]!.name, "organize");
  const p = plan(f, { journal });
  assert.ok(!names(p).includes(x));
  assert.ok(names(p).includes(y));
  assert.ok(names(p).includes(f[24]!.name));
});

test("a last line without its newline (torn tail) naming a run keeps it", () => {
  const f = twentyFive();
  const x = f[22]!.name;
  const journal = start(f[23]!.name, "organize") + `{"t":"mtime-bump","runId":"${x}","fi`;
  const p = plan(f, { journal });
  assert.ok(!names(p).includes(x));
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 20, journal: 1 });
});

test("an `apply <P>` run-start of a held run keeps folder P", () => {
  const f = twentyFive();
  const planFolder = f[22]!.name;
  const applyRun = idAgo(41, 0x999); // the apply run has no folder of its own
  const journal = start(applyRun, `apply ${planFolder} --only`) + bump(applyRun);
  const p = plan(f, { journal });
  assert.ok(!names(p).includes(planFolder));
  assert.equal(p.kept.journal, 1);
  // Once that run restored its times, P is free to go.
  const freed = plan(f, { journal: journal + restore(applyRun) + end(applyRun) });
  assert.ok(names(freed).includes(planFolder));
});

test("a journal that cannot be read: nothing goes", () => {
  const p = plan(twentyFive(), { journal: null });
  assert.deepEqual(p, { remove: [], bytes: 0, kept: ZERO_KEPT, others: 0, skipped: "journal-unreadable" });
});

test("runs/ is a link: nothing goes", () => {
  const p = plan([], { runsDir: "link" });
  assert.deepEqual(p, { remove: [], bytes: 0, kept: ZERO_KEPT, others: 0, skipped: "runs-link" });
});

test("missing runs/ and others are passed through", () => {
  const p = planRunsPrune({ inventory: { runsDir: "missing", folders: [], others: 0 }, latestPlanFolder: null, journalText: "", now: NOW, platform: PLATFORM });
  assert.deepEqual(p, { remove: [], bytes: 0, kept: ZERO_KEPT, others: 0, skipped: null });
  const q = planRunsPrune({ inventory: inv(twentyFive(), 4), latestPlanFolder: null, journalText: "", now: NOW, platform: PLATFORM });
  assert.equal(q.others, 4);
});

test("an inventory entry that is not run-shaped is never planned: it counts with the others", () => {
  const f = twentyFive();
  const odd = [own("20261001-120000-ab12.old"), own("20260231-120000-ab12"), own("20261001-120000-AB12")];
  const p = planRunsPrune({ inventory: inv([...f, ...odd], 1), latestPlanFolder: null, journalText: "", now: NOW, platform: PLATFORM });
  assert.equal(p.others, 4);
  assert.deepEqual(names(p), [f[24]!.name, f[23]!.name, f[22]!.name, f[21]!.name, f[20]!.name]);
  assert.deepEqual(p.kept, { ...ZERO_KEPT, newest: 20 });
});

test("runsHeldByJournal: the rule, piece by piece", () => {
  const a = "20261001-120000-aaaa";
  const b = "20261002-120000-bbbb";
  const c = "20261003-120000-cccc";
  const d = "20261004-120000-dddd";
  const e = "20261005-120000-eeee";
  const text =
    "\uFEFF" + start(a, "sync " + a) + bump(a) + restore(a) + end(a) + // all restored: not held
    bump(b) + // pending: held
    "\r\n" + "   \n" + // blank lines are not unreadable lines
    start(c, "organize") + `not json at all\r\n` + // unreadable, no id: the run before it (c)
    line({ t: "note", text: "no runId" }) + // valid JSON without a run id is unreadable too: still c
    `garbage mentioning ${d} and ${e}x\n`; // every run-id-shaped substring
  assert.deepEqual([...runsHeldByJournal(text, PLATFORM)].sort(), [b, c, d, e]);
  assert.deepEqual([...runsHeldByJournal("", PLATFORM)], []);
  assert.deepEqual([...runsHeldByJournal("garbage first line\n" + start(a, "organize") + end(a), PLATFORM)], []);
});

// ---------- inspectDisk: what status and doctor show (read-only) ----------

test("the disk limits, in binary units", () => {
  assert.equal(STATE_ITEM_BYTES, 100 * MB);
  assert.equal(JOURNAL_ITEM_BYTES, 20 * MB);
  assert.equal(T3_SESSIONS_WARN_BYTES, 5 * MB);
});

const file = (name: string, size: number): SizeEntry => ({ name, kind: "file", size });
const dirE = (name: string): SizeEntry => ({ name, kind: "dir", size: 0 });

/** A SizeFs over a fixed tree (folder path -> entries); every list call is recorded. */
function treeFs(tree: Record<string, SizeEntry[]>, calls: string[] = []): SizeFs {
  return { async list(dir) { calls.push(dir); return tree[dir] ?? []; } };
}

/** A journal whose first run ended long ago and folds about `mb` MB of file-time entries; a later run stays the newest. */
function foldableJournal(mb: number): string {
  const old = "20260601-120000-0a0a";
  const later = "20261201-120000-0b0b";
  let out = start(old, "sync " + old);
  const files = 400;
  const lines = Math.ceil((mb * MB) / (files * 80));
  for (let l = 0; l < lines; l++) {
    const paths = Array.from({ length: files }, (_, i) => `C:/work/demo/s${l}-${i}.jsonl`);
    out += line({ t: "mtime-bump", runId: old, files: paths.map((path) => ({ path, atimeMs: 1, mtimeMs: 2, targetMtimeMs: 3 })) });
    out += line({ t: "mtime-restore", runId: old, paths });
  }
  out += line({ t: "run-end", runId: old, at: "2026-06-01T12:05:00.000Z", status: "ok" });
  return out + start(later, "organize") + line({ t: "run-end", runId: later, at: "2026-12-01T12:05:00.000Z", status: "ok" });
}

/** A state folder of the given part sizes (journal, one backup, runs/ with `runs` folders 40+ days old). */
function stateTree(state: string, o: { journal?: number; backup?: number; runs?: { name: string; bytes: number }[] }): Record<string, SizeEntry[]> {
  const runsDir = join(state, "runs");
  const tree: Record<string, SizeEntry[]> = {
    [state]: [file("journal.jsonl", o.journal ?? 1000), ...(o.backup ? [file("journal.20260101-000000-abcd.bak.jsonl", o.backup)] : []), file("config.json", 200), dirE("runs")],
    [runsDir]: (o.runs ?? []).map((r) => dirE(r.name)),
  };
  for (const r of o.runs ?? []) tree[join(runsDir, r.name)] = [file("plan.md", r.bytes)];
  return tree;
}

test("inspectDisk: below both limits, `if-over` plans nothing; `always` plans anyway", async () => {
  const state = tempDir("t3sm-disk-");
  const runs = Array.from({ length: 25 }, (_, i) => ({ name: idAgo(40 + i, i), bytes: 1000 }));
  const fs = treeFs(stateTree(state, { journal: 5 * MB, runs }));
  let reads = 0;
  const readText = async (): Promise<string> => { reads++; return ""; };
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs, readText, plans: "if-over" });
  assert.equal(r.over, false);
  assert.equal(r.runs, null);
  assert.equal(r.journal, null);
  assert.equal(r.worth, false);
  assert.equal(r.size.journal, 5 * MB);
  assert.equal(r.size.runs, 25 * 1000);
  assert.equal(r.size.total, 5 * MB + 200 + 25 * 1000);
  assert.equal(reads, 0, "the journal is not read when nothing is planned");
  const a = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs, readText, plans: "always" });
  assert.equal(a.over, false);
  assert.equal(a.runs!.remove.length, 5);
  assert.deepEqual([a.journal!.runs, a.journal!.entries, a.journal!.bytesBefore], [0, 0, 0]);
  assert.equal(a.worth, false, "never worth below the limits");
});

test("inspectDisk: a 21 MB journal with an old run to fold is over and worth tidying", async () => {
  const state = tempDir("t3sm-disk-");
  const text = foldableJournal(1.2);
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs: treeFs(stateTree(state, { journal: 21 * MB })), readText: async () => text, plans: "if-over" });
  assert.equal(r.over, true);
  assert.ok(r.journal);
  assert.equal(r.journal.runs, 1);
  assert.equal(r.journal.bytesBefore, Buffer.byteLength(text));
  assert.ok(r.journal.bytesBefore - r.journal.bytesAfter >= MB);
  assert.ok(foldIsWorth(r.journal));
  assert.equal(r.worth, true);
  assert.deepEqual(r.runs!.remove, []);
});

test("inspectDisk: 120 MB that is all a backup, nothing to fold or prune: over, but not worth tidying", async () => {
  const state = tempDir("t3sm-disk-");
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs: treeFs(stateTree(state, { backup: 120 * MB })), readText: async () => "", plans: "if-over" });
  assert.equal(r.over, true);
  assert.equal(r.size.backups, 120 * MB);
  assert.deepEqual(r.runs!.remove, []);
  assert.equal(r.journal!.runs, 0);
  assert.equal(r.worth, false);
});

test("inspectDisk: old run folders worth 1 MB make it worth tidying while the journal fold alone is not", async () => {
  const state = tempDir("t3sm-disk-");
  const runs = Array.from({ length: 25 }, (_, i) => ({ name: idAgo(40 + i, i), bytes: 300 * 1024 }));
  const text = foldableJournal(0.1);
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs: treeFs(stateTree(state, { backup: 101 * MB, runs })), readText: async () => text, plans: "if-over" });
  assert.equal(r.runs!.remove.length, 5);
  assert.equal(r.runs!.bytes, 5 * 300 * 1024);
  assert.equal(r.journal!.runs, 1);
  assert.equal(foldIsWorth(r.journal!), false);
  assert.equal(r.worth, true);
});

test("inspectDisk: a journal that cannot be read plans no runs and no fold", async () => {
  const state = tempDir("t3sm-disk-");
  const runs = Array.from({ length: 25 }, (_, i) => ({ name: idAgo(40 + i, i), bytes: MB }));
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs: treeFs(stateTree(state, { journal: 25 * MB, runs })), readText: async () => null, plans: "if-over" });
  assert.equal(r.over, true);
  assert.equal(r.runs!.skipped, "journal-unreadable");
  assert.equal(r.journal, null);
  assert.equal(r.worth, false);
});

test("inspectDisk: a journal text passed in is used as it is; each folder is listed once", async () => {
  const state = tempDir("t3sm-disk-");
  const runs = Array.from({ length: 25 }, (_, i) => ({ name: idAgo(40 + i, i), bytes: 1000 }));
  const calls: string[] = [];
  const held = runs[24]!.name;
  const r = await inspectDisk(state, {
    now: NOW, platform: PLATFORM, fs: treeFs(stateTree(state, { journal: 30 * MB, runs }), calls),
    readText: async () => { throw new Error("must not read"); }, journalText: bump(held), plans: "if-over",
  });
  assert.equal(r.runs!.remove.length, 4);
  assert.equal(r.runs!.kept.journal, 1);
  assert.equal(new Set(calls).size, calls.length, `listed more than once: ${calls.join(", ")}`);
  const u = await inspectDisk(state, { now: NOW, platform: PLATFORM, fs: treeFs(stateTree(state, { journal: 30 * MB, runs })), journalText: null, plans: "if-over" });
  assert.equal(u.runs!.skipped, "journal-unreadable");
});

test("inspectDisk: the default reader takes a missing journal as empty", async () => {
  const state = tempDir("t3sm-disk-");
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, plans: "always" });
  assert.equal(r.over, false);
  assert.equal(r.size.total, 0);
  assert.equal(r.runs!.skipped, null);
  assert.deepEqual([r.journal!.runs, r.journal!.entries, r.journal!.bytesBefore], [0, 0, 0]);
  assert.equal(r.cacheEviction, null);
});

test("inspectDisk: the discovery cache's newest eviction record", async () => {
  const state = tempDir("t3sm-disk-");
  await mkdir(join(state, "cache"));
  await writeFile(join(state, "cache", "claude-discovery.json"), JSON.stringify({ version: 1, evicted: { at: "2026-12-06T10:00:00.000Z", entries: 12 }, entries: {} }));
  const r = await inspectDisk(state, { now: NOW, platform: PLATFORM, plans: "if-over" });
  assert.deepEqual(r.cacheEviction, { at: "2026-12-06T10:00:00.000Z", entries: 12 });
  assert.ok(r.size.cache > 0);
});

test("runsHeldByJournal: every bump or restore pendingBumps counts as malformed holds its run, and only those", () => {
  const f = (o: Record<string, unknown>): Record<string, unknown> => ({ path: "C:/work/demo/a.jsonl", atimeMs: 1, mtimeMs: 2, ...o });
  const bad: unknown[] = [
    { t: "mtime-bump", files: "nope" }, { t: "mtime-bump", files: null }, { t: "mtime-bump" }, { t: "mtime-bump", files: [null] },
    { t: "mtime-bump", files: ["C:/work/demo/a.jsonl"] }, { t: "mtime-bump", files: [f({ path: "" })] }, { t: "mtime-bump", files: [f({ path: 3 })] },
    { t: "mtime-bump", files: [f({ atimeMs: "1" })] }, { t: "mtime-bump", files: [f({ mtimeMs: null })] }, { t: "mtime-bump", files: [f({ atimeMs: undefined })] },
    { t: "mtime-bump", files: [f({}), f({ mtimeMs: Number.NaN })] },
    { t: "mtime-restore", paths: "C:/work/demo/a.jsonl" }, { t: "mtime-restore" }, { t: "mtime-restore", paths: ["C:/work/demo/a.jsonl", null] },
  ];
  bad.forEach((e, i) => {
    const runId = `20261001-120000-${(0xa000 + i).toString(16)}`;
    // NaN does not survive JSON: written as a raw line so the entry reads back with null.
    const text = line({ ...(e as object), runId });
    assert.ok(runsHeldByJournal(text, PLATFORM).has(runId), `held: ${text}`);
  });
  const ok = "20261001-120000-b000";
  const good = line({ t: "mtime-bump", runId: ok, files: [f({}), f({ path: "C:/work/demo/b.jsonl", targetMtimeMs: "x" })] }) +
    line({ t: "mtime-restore", runId: ok, paths: ["C:/work/demo/a.jsonl", "C:/work/demo/b.jsonl"] }) + line({ t: "mtime-restore", runId: ok, paths: [] });
  assert.deepEqual([...runsHeldByJournal(good, PLATFORM)], []);
});

test("readJournalText: a missing file reads as empty text, any other error as null, a file as its text; a reader can be injected", async () => {
  const state = tempDir("t3sm-jtext-");
  const file = join(state, "journal.jsonl");
  assert.equal(await readJournalText(file), "", "ENOENT: no journal yet");
  await writeFile(file, "abc\n");
  assert.equal(await readJournalText(file), "abc\n");
  // A folder where the file should be: EISDIR, not ENOENT.
  await mkdir(join(state, "dir.jsonl"));
  assert.equal(await readJournalText(join(state, "dir.jsonl")), null, "unreadable: null");
  assert.equal(await readJournalText("x", async () => Buffer.from("from a buffer")), "from a buffer");
  assert.equal(await readJournalText("x", async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }), null);
});

test("tidyGains: the run folders only when some go and hold bytes, the journal only when the fold is worth it", () => {
  const size = { total: 0, journal: 0, backups: 0, runs: 0, cache: 0, logs: 0, t3Sessions: 0, other: 0 };
  const runs = (n: number, bytes: number): RunsPrunePlan => ({
    remove: Array.from({ length: n }, (_, i) => ({ name: idAgo(40 + i, i), bytes: n === 0 ? 0 : bytes / n })), bytes, kept: { ...ZERO_KEPT }, others: 0, skipped: null,
  });
  const report = (r: RunsPrunePlan | null, j: DiskReport["journal"]): DiskReport => ({ size, over: true, runs: r, journal: j, worth: true, cacheEviction: null });
  const worthFold = { runs: 1, entries: 9, bytesBefore: 3 * MB, bytesAfter: MB };
  const smallFold = { runs: 1, entries: 9, bytesBefore: MB, bytesAfter: MB - 10 };
  assert.deepEqual(tidyGains(report(runs(2, 2 * MB), worthFold)), { runsBytes: 2 * MB, journal: { bytesBefore: 3 * MB, bytesAfter: MB } });
  assert.deepEqual(tidyGains(report(runs(2, 2 * MB), smallFold)), { runsBytes: 2 * MB, journal: null });
  assert.deepEqual(tidyGains(report(runs(0, 0), worthFold)), { runsBytes: null, journal: { bytesBefore: 3 * MB, bytesAfter: MB } });
  assert.deepEqual(tidyGains(report(runs(1, 0), worthFold)).runsBytes, null, "a folder of 0 bytes frees nothing worth saying");
  assert.deepEqual(tidyGains(report(null, null)), { runsBytes: null, journal: null });
});

// ---------- P13: the journal's held runs are computed only when a folder needs them ----------

/** A heldRuns that counts its calls and answers like the real one. */
function countingHeld(): { calls: number; fn: (text: string, platform: NodeJS.Platform) => Set<string> } {
  const c = { calls: 0, fn: (text: string, platform: NodeJS.Platform): Set<string> => { c.calls++; return runsHeldByJournal(text, platform); } };
  return c;
}

function planWith(folders: RunFolder[], held: ReturnType<typeof countingHeld>, o: { latest?: string | null; journal?: string | null } = {}): RunsPrunePlan {
  return planRunsPrune({
    inventory: inv(folders), latestPlanFolder: o.latest ?? null, journalText: o.journal === undefined ? "" : o.journal,
    now: NOW, platform: PLATFORM, heldRuns: held.fn,
  });
}

test("the journal's held runs: never asked when every folder is young, or among the 20 newest, or active, or a plan", () => {
  const young = countingHeld();
  const p1 = planWith(Array.from({ length: 30 }, (_, i) => own(idAgo(1, i))), young, { journal: bump(idAgo(1, 3)) });
  assert.equal(young.calls, 0, "all young");
  assert.deepEqual(p1.kept, { ...ZERO_KEPT, young: 30 });
  const few = countingHeld();
  planWith(Array.from({ length: 19 }, (_, i) => own(idAgo(100, i))), few, { journal: bump(idAgo(100, 0)) });
  assert.equal(few.calls, 0, "19 old folders are all among the newest 20");
  const active = countingHeld();
  const f = twentyFive().map((x, i) => (i >= 20 ? own(x.name, x.bytes, false, NOW - 60_000) : x));
  const pa = planWith(f, active);
  assert.equal(active.calls, 0, "the 5 oldest are active, the other 20 are the newest");
  assert.deepEqual(pa.kept, { ...ZERO_KEPT, active: 5, newest: 20 });
  const planned = countingHeld();
  const g = twentyFive();
  const pp = planWith(g.map((x, i) => (i >= 20 ? own(x.name, x.bytes, true) : x)), planned, { latest: g[24]!.name });
  assert.equal(planned.calls, 1, "four of the five oldest are not protected by a plan: one is asked");
  assert.equal(pp.kept.plan, 2);
});

test("the journal's held runs: asked once for 25 old folders, and not when the journal is unreadable", () => {
  const h = countingHeld();
  const f = twentyFive();
  const p = planWith(f, h, { journal: bump(f[22]!.name) });
  assert.equal(h.calls, 1);
  assert.equal(p.kept.journal, 1);
  assert.equal(p.remove.length, 4);
  const u = countingHeld();
  const q = planWith(twentyFive(), u, { journal: null });
  assert.equal(u.calls, 0);
  assert.equal(q.skipped, "journal-unreadable");
  const l = countingHeld();
  const r = planRunsPrune({ inventory: { runsDir: "link", folders: twentyFive(), others: 0 }, latestPlanFolder: null, journalText: "", now: NOW, platform: PLATFORM, heldRuns: l.fn });
  assert.equal(l.calls, 0);
  assert.equal(r.skipped, "runs-link");
});

/** The eager planner as it was before P13: the held runs first, then the same decision for every folder. */
function eagerPlan(i: { inventory: RunsInventory; latestPlanFolder: string | null; journalText: string | null; now: number; platform: NodeJS.Platform }): RunsPrunePlan {
  const runShaped = i.inventory.folders.filter((f) => isRunFolderName(f.name));
  const others = i.inventory.others + i.inventory.folders.length - runShaped.length;
  const zero = { young: 0, active: 0, newest: 0, plan: 0, journal: 0, foreign: 0, link: 0 };
  if (i.inventory.runsDir === "link") return { remove: [], bytes: 0, kept: { ...zero }, others, skipped: "runs-link" };
  if (i.journalText === null) return { remove: [], bytes: 0, kept: { ...zero }, others, skipped: "journal-unreadable" };
  const held = runsHeldByJournal(i.journalText, i.platform);
  const byName = [...runShaped].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const newest = new Set(byName.slice(-RUNS_KEEP_NEWEST).map((f) => f.name));
  const newestPlan = byName.filter((f) => f.hasPlan).at(-1)?.name ?? null;
  const oldest = i.now - RUNS_KEEP_DAYS * DAY;
  const kept = { ...zero };
  const remove: { name: string; bytes: number }[] = [];
  for (const f of byName) {
    const t = runIdTime(f.name);
    const reason: keyof typeof zero | null =
      t === null || t >= oldest ? "young"
      : f.newestMtimeMs !== null && isActive(f.newestMtimeMs, i.now) ? "active"
      : newest.has(f.name) ? "newest"
      : f.name === i.latestPlanFolder || f.name === newestPlan ? "plan"
      : held.has(f.name) ? "journal"
      : f.kind === "foreign" ? "foreign"
      : f.kind === "link" ? "link"
      : null;
    if (reason) kept[reason]++;
    else remove.push({ name: f.name, bytes: f.bytes });
  }
  return { remove, bytes: remove.reduce((a, r) => a + r.bytes, 0), kept, others, skipped: null };
}

/** A small seeded generator (mulberry32): the same seed gives the same inventory. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("the lazy planner equals the eager one over 200 seeded inventories", () => {
  let asked = 0;
  let unasked = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
    const count = Math.floor(r() * 45);
    const folders: RunFolder[] = [];
    for (let k = 0; k < count; k++) {
      const age = pick([0.5, 3, 29, 31, 45, 60, 90, 200, -10]); // days; negative: a future id
      const name = idAgo(age, k + 1);
      const newestMtimeMs = r() < 0.12 ? pick([NOW - 60_000, NOW + 3_600_000, NOW - 11 * 60_000]) : r() < 0.5 ? NOW - 40 * DAY : null;
      folders.push({ name, bytes: Math.floor(r() * 1000), hasPlan: r() < 0.15, kind: pick(["own", "own", "own", "foreign", "link"] as const), newestMtimeMs });
    }
    if (r() < 0.2) folders.push(own("20261001-120000-ab12.old"), own("not-a-run"));
    let journal: string | null = "";
    const roll = r();
    if (roll < 0.06) journal = null;
    else if (roll < 0.15) journal = "";
    else {
      journal = "";
      for (const f of folders) {
        const x = r();
        if (x < 0.15) journal += bump(f.name);
        else if (x < 0.25) journal += bump(f.name) + restore(f.name);
        else if (x < 0.3) journal += line({ t: "mtime-bump", runId: f.name, files: "nope" });
        else if (x < 0.34) journal += `{"t":"mtime-bump","runId":"${f.name}","fi\n`;
        else if (x < 0.37) journal += start(idAgo(1, 0x7000 + seed), `apply ${f.name}`) + bump(idAgo(1, 0x7000 + seed));
        else if (x < 0.4) journal += `garbage\n`;
      }
    }
    const latest = r() < 0.4 && folders.length ? pick(folders).name : null;
    const runsDir = r() < 0.05 ? "link" as const : "ok" as const;
    const input: { inventory: RunsInventory; latestPlanFolder: string | null; journalText: string | null; now: number; platform: NodeJS.Platform } =
      { inventory: { runsDir, folders, others: Math.floor(r() * 3) }, latestPlanFolder: latest, journalText: journal, now: NOW, platform: PLATFORM };
    const eager = eagerPlan({ ...input, inventory: { ...input.inventory, folders: [...folders] } });
    const counter = countingHeld();
    const lazy = planRunsPrune({ ...input, inventory: { ...input.inventory, folders: [...folders] }, heldRuns: counter.fn });
    assert.deepEqual(lazy, eager, `seed ${seed}`);
    assert.ok(counter.calls <= 1, `seed ${seed}: asked ${counter.calls} times`);
    if (counter.calls === 1) asked++; else unasked++;
    // The default (no heldRuns) is the real one and gives the same answer.
    assert.deepEqual(planRunsPrune({ ...input, inventory: { ...input.inventory, folders: [...folders] } }), eager, `seed ${seed} default`);
  }
  assert.ok(asked > 20 && unasked > 20, `the seeds should reach both branches (asked ${asked}, not asked ${unasked})`);
});
