// `t3sm tidy` (spec 2026-12-06, part 3.1): a preview, then, after a yes, the runs step (old run folders, file by file)
// and the journal step (`journal compact`'s fold, only when it saves at least 1 MB). Lock, then recovery, before any
// write; a preview writes nothing and takes no lock; a missing state folder is never created.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { main, type Io } from "../../src/cli/main.ts";
import { tidyCommand, type TidyDeps } from "../../src/cli/commands/tidy.ts";
import { nodeCompactFs } from "../../src/core/compact.ts";
import { acquireLock } from "../../src/core/lock.ts";
import type { JournalEntry } from "../../src/core/types.ts";
import { resetElevatedWarning } from "../../src/ops/elevated.ts";
import { realTidyFs, type TidyFs } from "../../src/ops/tidy.ts";
import { tempDir } from "../tempDir.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const OLD = "2026-05-01T10:00:00.000Z";
const RECENT = "2026-12-05T10:00:00.000Z";

/** Run folder i (1-based) of September 2026: all older than 30 days on NOW, sorted by i. */
const folder = (i: number): string => `202609${String(i).padStart(2, "0")}-120000-aa${String(i).padStart(2, "0")}`;

function fakeIo(state: string, over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), isTTY: false, prompt: async () => "", env: { T3SM_HOME: state, LANG: "en_US.UTF-8" }, ...over };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/** The deps every test passes: a fixed clock and a shell that is never elevated (net.exe never runs). */
const depsAt = (home: string): TidyDeps => ({ home, now: () => NOW, elevated: async () => false });

/**
 * Dates a file as written when its run was (September 2026), as a real plan's files are: the wall clock may be past
 * NOW, and a run folder with a file written in the last 10 minutes of NOW (or later) is kept as active.
 */
const SETTLED_S = Date.parse("2026-09-01T12:00:00Z") / 1000;
const settle = (path: string): void => utimesSync(path, SETTLED_S, SETTLED_S);

interface Setup { root: string; state: string; journal: string; pendingFile: string; deps: TidyDeps }

/**
 * A state folder with `folders` old run folders (plan.md and plan.json each) and a journal: an old finished run A whose
 * file times (`files` of them) were all put back, optionally a run P with a bump not put back yet, and a recent run R.
 * With files = 10000 the fold saves well over 1 MB; with 3, a few hundred bytes.
 */
function setup(o: { folders?: number; files?: number; pending?: boolean } = {}): Setup {
  const root = tempDir("t3sm-tidy-cli-");
  const state = join(root, "state");
  const home = join(root, "home");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  for (let i = 1; i <= (o.folders ?? 25); i++) {
    mkdirSync(join(state, "runs", folder(i)), { recursive: true });
    writeFileSync(join(state, "runs", folder(i), "plan.md"), "# plan\n");
    writeFileSync(join(state, "runs", folder(i), "plan.json"), "{}\n");
    for (const f of ["plan.md", "plan.json"]) settle(join(state, "runs", folder(i), f));
  }
  const pendingFile = join(home, "p.jsonl");
  writeFileSync(pendingFile, "x");
  const paths = Array.from({ length: o.files ?? 10000 }, (_, i) => join(home, `f${i}.jsonl`));
  const es: JournalEntry[] = [
    { t: "run-start", runId: "A", at: OLD, command: "sync A" },
    { t: "mtime-bump", runId: "A", files: paths.map((path) => ({ path, atimeMs: 1_700_000_000_000, mtimeMs: 1_700_000_000_000, targetMtimeMs: 1_900_000_000_000 })) },
    { t: "mtime-restore", runId: "A", paths },
    { t: "run-end", runId: "A", at: OLD, status: "ok" },
  ];
  if (o.pending) {
    es.push(
      { t: "run-start", runId: "P", at: OLD, command: "sync P" },
      { t: "mtime-bump", runId: "P", files: [{ path: pendingFile, atimeMs: 1_700_000_000_000, mtimeMs: 1_700_000_000_000, targetMtimeMs: 1_900_000_000_000 }] },
      { t: "run-end", runId: "P", at: OLD, status: "partial" },
    );
    utimesSync(pendingFile, 1_900_000_000, 1_900_000_000); // the bump is still on the file: recovery puts it back
  }
  es.push({ t: "run-start", runId: "R", at: RECENT, command: "sync R" }, { t: "run-end", runId: "R", at: RECENT, status: "ok" });
  const journal = join(state, "journal.jsonl");
  writeFileSync(journal, es.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { root, state, journal, pendingFile, deps: depsAt(home) };
}

/** Every file below `dir` with its bytes (base64), and every folder. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const k = relative(dir, p).replaceAll("\\", "/");
      if (e.isDirectory()) { out[k + "/"] = ""; walk(p); } else out[k] = readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

const runsLeft = (state: string): string[] => readdirSync(join(state, "runs")).sort();
const backups = (state: string): string[] => readdirSync(state).filter((n) => n.endsWith(".bak.jsonl"));
const oldest5 = [1, 2, 3, 4, 5].map(folder);
const newest20 = Array.from({ length: 20 }, (_, i) => folder(i + 6));

interface TidyJson {
  version: number;
  dryRun: boolean;
  size: { total: number; journal: number; runs: number };
  runs: { remove: { id: string; bytes: number }[]; bytes: number; kept: Record<string, number>; skipped: string | null; removed?: { id: string; bytes: number }[]; failed?: { id: string; code: string }[]; refused?: { id: string; why: string }[] } | null;
  journal: { runs: number; entries: number; bytesBefore: number; bytesAfter: number; skipped?: string; backup?: string | null; error?: string } | null;
}

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: synthetic`), { code });

test("tidy on a non-terminal without --yes: the preview, exit 2, nothing changed and no lock left", async () => {
  const s = setup();
  const before = snapshot(s.state);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand([], f.io, s.deps), 2);
  assert.match(f.out(), /Run folders older than 30 days, beyond the newest 20/);
  assert.match(f.out(), /Journal entries of runs ended over 90 days ago/);
  assert.match(f.out(), /20 are among the newest 20 run folders/);
  assert.match(f.out(), /kept as a backup/);
  assert.match(f.out(), /cannot undo it/);
  assert.match(f.out(), /State folder now:/);
  assert.match(f.err(), /--yes/);
  assert.deepEqual(snapshot(s.state), before);
  assert.equal(existsSync(join(s.state, "lock")), false);
});

test("tidy --dry-run: the preview, exit 0, nothing changed", async () => {
  const s = setup();
  const before = snapshot(s.state);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run"], f.io, s.deps), 0);
  assert.match(f.out(), /Dry run: nothing was changed/);
  assert.deepEqual(snapshot(s.state), before);
});

test("tidy --dry-run --json: one JSON object, dryRun true, the folders it would remove and the journal's sizes", async () => {
  const s = setup();
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run", "--json"], f.io, s.deps), 0);
  const j = JSON.parse(f.out()) as TidyJson;
  assert.equal(j.version, 1);
  assert.equal(j.dryRun, true);
  assert.ok(j.size.total > 0 && j.size.journal > 0 && j.size.runs > 0);
  assert.deepEqual(j.runs!.remove.map((r) => r.id), oldest5);
  assert.equal(j.runs!.bytes, j.runs!.remove.reduce((a, r) => a + r.bytes, 0));
  assert.equal(j.runs!.kept["newest"], 20);
  assert.equal(j.runs!.skipped, null);
  assert.equal(j.runs!.removed, undefined);
  assert.equal(j.journal!.runs, 1);
  assert.ok(j.journal!.bytesBefore - j.journal!.bytesAfter > 1024 * 1024);
  assert.equal(j.journal!.skipped, undefined);
  assert.equal(j.journal!.backup, undefined);
});

test("tidy --yes: the 5 oldest folders go, the journal is folded with a backup, exit 0", async () => {
  const s = setup();
  const before = readFileSync(s.journal, "utf8");
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes"], f.io, s.deps), 0, f.err());
  assert.deepEqual(runsLeft(s.state), newest20);
  assert.match(f.out(), /Removed 5 run folders/);
  assert.match(f.out(), /Folded 1 run \(2 entries\) out of the journal/);
  assert.equal(backups(s.state).length, 1);
  assert.ok(readFileSync(join(s.state, backups(s.state)[0]!), "utf8").startsWith(before), "the backup is the journal as it was");
  assert.ok(statSync(s.journal).size < before.length);
  assert.equal(existsSync(join(s.state, "lock")), false);
});

test("tidy --yes --json: what was removed and the backup shown with ~", async () => {
  const s = setup();
  const f = fakeIo(s.state, { env: { T3SM_HOME: s.state, LANG: "en_US.UTF-8" } });
  const deps = { ...s.deps, home: s.root };
  assert.equal(await tidyCommand(["--yes", "--json"], f.io, deps), 0, f.err());
  const j = JSON.parse(f.out()) as TidyJson;
  assert.equal(j.dryRun, false);
  assert.deepEqual(j.runs!.removed!.map((r) => r.id), oldest5);
  assert.deepEqual(j.runs!.failed, []);
  assert.deepEqual(j.runs!.refused, []);
  assert.match(j.journal!.backup!, /^~[\\/]state[\\/]journal\.\S+\.bak\.jsonl$/);
  assert.equal(j.journal!.error, undefined);
});

test("tidy --runs --yes leaves journal.jsonl byte-identical; --json shows the journal step as null", async () => {
  const s = setup();
  const before = readFileSync(s.journal);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--runs", "--yes", "--json"], f.io, s.deps), 0, f.err());
  assert.deepEqual(readFileSync(s.journal), before);
  assert.deepEqual(backups(s.state), []);
  assert.deepEqual(runsLeft(s.state), newest20);
  const j = JSON.parse(f.out()) as TidyJson;
  assert.equal(j.journal, null);
});

test("tidy --journal --yes leaves runs/ as it is; --json shows the runs step as null", async () => {
  const s = setup();
  const before = snapshot(join(s.state, "runs"));
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--journal", "--yes", "--json"], f.io, s.deps), 0, f.err());
  assert.deepEqual(snapshot(join(s.state, "runs")), before);
  assert.equal(backups(s.state).length, 1);
  const j = JSON.parse(f.out()) as TidyJson;
  assert.equal(j.runs, null);
  assert.equal(typeof j.journal!.backup, "string");
});

test("a fold that saves under 1 MB is skipped: journal.jsonl byte-identical, no backup, the preview says why", async () => {
  const s = setup({ files: 3 });
  const before = readFileSync(s.journal);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes"], f.io, s.deps), 0, f.err());
  assert.deepEqual(readFileSync(s.journal), before);
  assert.deepEqual(backups(s.state), []);
  assert.match(f.out().replace(/\n\s*/g, " "), /The journal step is skipped: folding saves only \d+ KB, under 1 MB/);
  assert.deepEqual(runsLeft(s.state), newest20, "the runs step still ran");
  const d = fakeIo(s.state);
  assert.equal(await tidyCommand(["--journal", "--dry-run", "--json"], d.io, s.deps), 0);
  assert.equal((JSON.parse(d.out()) as TidyJson).journal!.skipped, "not-worth");
});

test("nothing worth doing: the preview says so and exits 0 even off a terminal without --yes", async () => {
  const s = setup({ folders: 10, files: 3 });
  const before = snapshot(s.state);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand([], f.io, s.deps), 0);
  assert.match(f.out(), /Nothing to tidy/);
  assert.equal(f.err(), "");
  assert.deepEqual(snapshot(s.state), before);
});

test("the journal step failing after the runs step: --json lists the removed folders and the error class, exit non-zero", async () => {
  const s = setup();
  const compactFs = { ...nodeCompactFs, writeNew: async () => { throw Object.assign(new Error("ENOSPC: synthetic"), { code: "ENOSPC" }); } };
  const f = fakeIo(s.state);
  const code = await tidyCommand(["--yes", "--json"], f.io, { ...s.deps, compactFs });
  assert.notEqual(code, 0);
  const j = JSON.parse(f.out()) as TidyJson;
  assert.deepEqual(j.runs!.removed!.map((r) => r.id), oldest5);
  assert.equal(j.journal!.error, "Error");
  assert.deepEqual(backups(s.state), []);
  assert.deepEqual(runsLeft(s.state), newest20);
});

test("the journal step failing after the runs step: on the screen the removed folders are printed, then the error propagates", async () => {
  const s = setup();
  const compactFs = { ...nodeCompactFs, writeNew: async () => { throw new Error("synthetic write failure"); } };
  const f = fakeIo(s.state);
  await assert.rejects(tidyCommand(["--yes"], f.io, { ...s.deps, compactFs }), /synthetic write failure/);
  assert.match(f.out(), /Removed 5 run folders/);
  assert.deepEqual(runsLeft(s.state), newest20);
  assert.equal(existsSync(join(s.state, "lock")), false);
});

test("a journal that cannot be read (a folder in its place): the preview says so, both steps skipped honestly, exit 1, nothing changed", async () => {
  const s = setup();
  rmSync(s.journal);
  mkdirSync(s.journal);
  const before = snapshot(s.state);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand([], f.io, s.deps), 1);
  assert.match(f.out(), /The journal could not be read/);
  assert.doesNotMatch(f.out(), /Nothing to tidy/);
  const d = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run"], d.io, s.deps), 1);
  assert.doesNotMatch(d.out(), /Nothing to tidy/);
  const both = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run", "--json"], both.io, s.deps), 1);
  const j = JSON.parse(both.out()) as TidyJson;
  assert.equal(j.runs!.skipped, "journal-unreadable");
  assert.deepEqual(j.runs!.remove, []);
  assert.equal(j.journal!.skipped, "unreadable");
  const jo = fakeIo(s.state);
  assert.equal(await tidyCommand(["--journal", "--dry-run", "--json"], jo.io, s.deps), 1);
  const jj = JSON.parse(jo.out()) as TidyJson;
  assert.equal(jj.runs, null);
  assert.equal(jj.journal!.skipped, "unreadable");
  const ro = fakeIo(s.state);
  assert.equal(await tidyCommand(["--runs", "--dry-run", "--json"], ro.io, s.deps), 1);
  const rj = JSON.parse(ro.out()) as TidyJson;
  assert.equal(rj.journal, null);
  assert.equal(rj.runs!.skipped, "journal-unreadable");
  assert.deepEqual(snapshot(s.state), before);
});

test("tidy --yes --json with a journal that is a folder: recovery fails under the lock, a JSON object names the error class, exit 1, nothing changed", async () => {
  const s = setup();
  rmSync(s.journal);
  mkdirSync(s.journal);
  const before = snapshot(s.state);
  const f = fakeIo(s.state);
  const code = await tidyCommand(["--yes", "--json"], f.io, s.deps);
  assert.ok(code >= 1, `exit ${code}`);
  const j = JSON.parse(f.out()) as TidyJson & { error: string };
  assert.equal(j.dryRun, false);
  assert.equal(j.runs, null);
  assert.equal(j.journal, null);
  assert.equal(j.error, "Error", "the error class only: never its message, which names paths");
  assert.ok(j.size.total > 0);
  assert.doesNotMatch(f.out(), /EISDIR|journal\.jsonl/);
  assert.deepEqual(snapshot(s.state), before);
  assert.equal(existsSync(join(s.state, "lock")), false);
  // On the screen the error still goes to main's error panel.
  await assert.rejects(tidyCommand(["--yes"], fakeIo(s.state).io, s.deps));
});

test("a journal read failing with EACCES under the lock: --yes changes nothing, says why, exit 1, never 'Nothing to tidy'", async () => {
  const s = setup();
  const compactFs = { ...nodeCompactFs, readFile: async () => { throw errno("EACCES"); } };
  const before = snapshot(s.state);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes"], f.io, { ...s.deps, compactFs }), 1);
  assert.match(f.out(), /The journal could not be read/);
  assert.doesNotMatch(f.out(), /Nothing to tidy/);
  const both = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes", "--json"], both.io, { ...s.deps, compactFs }), 1);
  const j = JSON.parse(both.out()) as TidyJson;
  assert.equal(j.dryRun, false);
  assert.equal(j.runs!.skipped, "journal-unreadable");
  assert.deepEqual(j.runs!.removed, []);
  assert.equal(j.journal!.skipped, "unreadable");
  const jo = fakeIo(s.state);
  assert.equal(await tidyCommand(["--journal", "--yes", "--json"], jo.io, { ...s.deps, compactFs }), 1);
  const jj = JSON.parse(jo.out()) as TidyJson;
  assert.equal(jj.runs, null);
  assert.equal(jj.journal!.skipped, "unreadable");
  const ro = fakeIo(s.state);
  assert.equal(await tidyCommand(["--runs", "--yes", "--json"], ro.io, { ...s.deps, compactFs }), 1);
  assert.equal((JSON.parse(ro.out()) as TidyJson).runs!.skipped, "journal-unreadable");
  assert.deepEqual(snapshot(s.state), before);
});

test("tidy writes nothing while another run holds the lock", async () => {
  const s = setup();
  const lock = await acquireLock(s.state);
  assert.ok(lock);
  try {
    const before = snapshot(s.state);
    const f = fakeIo(s.state);
    assert.equal(await tidyCommand(["--yes"], f.io, s.deps), 0);
    assert.match(f.out(), /Another t3sm run is in progress/);
    assert.deepEqual(snapshot(s.state), before);
  } finally { await lock!.release(); }
});

test("tidy --yes --json while another run holds the lock: a locked JSON object on stdout, the busy line on stderr, exit 0", async () => {
  const s = setup({ files: 3 });
  const lock = await acquireLock(s.state);
  assert.ok(lock);
  try {
    const before = snapshot(s.state);
    const f = fakeIo(s.state);
    assert.equal(await tidyCommand(["--yes", "--json"], f.io, s.deps), 0);
    const j = JSON.parse(f.out()) as TidyJson & { locked: boolean };
    // The same keys as every other tidy JSON object: the sizes as measured (read-only, no lock needed), no plan.
    assert.deepEqual(Object.keys(j), ["version", "locked", "dryRun", "size", "runs", "journal"]);
    assert.deepEqual({ ...j, size: null }, { version: 1, locked: true, dryRun: false, size: null, runs: null, journal: null });
    assert.ok(j.size.total > 0 && j.size.runs > 0 && j.size.journal > 0, JSON.stringify(j.size));
    assert.match(f.err(), /Another t3sm run is in progress/);
    assert.deepEqual(snapshot(s.state), before);
  } finally { await lock!.release(); }
});

test("recovery comes first: the pending bump's mtime-restore is in the journal before the first unlink (invariant 3)", async () => {
  const s = setup({ pending: true, files: 3 });
  const seen: boolean[] = [];
  const fs: TidyFs = {
    ...realTidyFs,
    unlink: async (p) => {
      seen.push(/"t":"mtime-restore","runId":"P"/.test(readFileSync(s.journal, "utf8")));
      return realTidyFs.unlink(p);
    },
  };
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes"], f.io, { ...s.deps, fs }), 0, f.err());
  assert.match(f.err(), /Restored the file times of 1 transcript/);
  assert.equal(statSync(s.pendingFile).mtimeMs, 1_700_000_000_000);
  assert.ok(seen.length > 0);
  assert.equal(seen[0], true, "the first unlink came after the restore was journaled");
});

test("a folder that cannot be deleted: exit 1, its id and code named, the others gone", async () => {
  const s = setup({ files: 3 });
  const bad = folder(2);
  const fs: TidyFs = { ...realTidyFs, unlink: async (p) => { if (p.includes(bad)) throw Object.assign(new Error("EPERM: synthetic"), { code: "EPERM" }); return realTidyFs.unlink(p); } };
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes"], f.io, { ...s.deps, fs }), 1);
  assert.match(f.out() + f.err(), new RegExp(`${bad}[^\\n]*EPERM`));
  assert.match(f.out().replace(/\n\s*/g, " "), /Close what may be using it, then run t3sm tidy again\./);
  const pt = fakeIo(s.state, { lang: "pt" });
  const fsPt: TidyFs = { ...realTidyFs, unlink: async () => { throw Object.assign(new Error("EBUSY: synthetic"), { code: "EBUSY" }); } };
  writeFileSync(join(s.state, "runs", bad, "plan.json"), "{}");
  settle(join(s.state, "runs", bad, "plan.json"));
  assert.equal(await tidyCommand(["--yes", "--runs"], pt.io, { ...s.deps, fs: fsPt }), 1);
  assert.match(pt.out().replace(/\n\s*/g, " "), /Fecha o que a possa estar a usar e corre t3sm tidy outra vez\./);
  assert.match(f.out(), /Removed 4 run folders/);
  assert.deepEqual(runsLeft(s.state), [bad, ...newest20]);
});

test("a run folder swapped for a link part-way: exit 1; the screen says tidy stopped inside it after removing some files; --json marks it partial", async () => {
  for (const mode of ["en", "json", "pt"] as const) {
    const json = mode === "json";
    const s = setup({ files: 3 });
    const outside = tempDir("t3sm-tidy-out-");
    writeFileSync(join(outside, "plan.md"), "keep");
    const first = join(s.state, "runs", folder(1));
    const fs: TidyFs = {
      ...realTidyFs,
      unlink: async (p) => {
        await realTidyFs.unlink(p);
        if (p === join(first, "plan.json")) { renameSync(first, join(s.state, "moved")); symlinkSync(outside, first, process.platform === "win32" ? "junction" : "dir"); }
      },
    };
    const f = fakeIo(s.state, mode === "pt" ? { lang: "pt" } : {});
    assert.equal(await tidyCommand(json ? ["--yes", "--json"] : ["--yes"], f.io, { ...s.deps, fs }), 1, f.err());
    assert.deepEqual(readdirSync(outside), ["plan.md"]);
    if (json) {
      assert.deepEqual((JSON.parse(f.out()) as TidyJson).runs!.refused, [{ id: folder(1), why: "link", partial: true }]);
    } else if (mode === "pt") {
      // Worded like the other tidy messages: no first person.
      assert.match(f.out().replace(/\n\s*/g, " "), new RegExp(`O tidy parou dentro da pasta de execução ${folder(1)} depois de apagar alguns dos seus ficheiros: a pasta mudou enquanto o tidy corria\\.`));
    } else {
      const text = f.out().replace(/\n\s*/g, " ");
      assert.match(text, new RegExp(`Stopped inside run folder ${folder(1)} after removing some of its files: it changed while tidy ran`));
      assert.doesNotMatch(text, new RegExp(`Left run folder ${folder(1)} as it is`));
      assert.match(text, /Removed 4 run folders/);
    }
  }
});

test("an old run folder with a file written in the last 10 minutes is kept as active (a clock set back); the preview says why", async () => {
  const s = setup({ files: 3 });
  const twoMinutesAgo = (NOW - 120_000) / 1000;
  utimesSync(join(s.state, "runs", folder(1), "plan.md"), twoMinutesAgo, twoMinutesAgo);
  const j = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run", "--json"], j.io, s.deps), 0);
  const o = JSON.parse(j.out()) as TidyJson;
  assert.equal(o.runs!.kept["active"], 1);
  assert.deepEqual(o.runs!.remove.map((r) => r.id), oldest5.slice(1));
  const en = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run"], en.io, s.deps), 0);
  assert.match(en.out().replace(/\n\s*/g, " "), /1 holds a file written in the last 10 minutes: kept\./);
  const pt = fakeIo(s.state, { lang: "pt" });
  assert.equal(await tidyCommand(["--dry-run"], pt.io, s.deps), 0);
  assert.match(pt.out().replace(/\n\s*/g, " "), /1 tem um ficheiro escrito nos últimos 10 minutos: fica\./);
});

test("a missing state folder: nothing to tidy, exit 0, the folder is not created", async () => {
  const root = tempDir("t3sm-tidy-cli-");
  const state = join(root, "state");
  for (const args of [[], ["--yes"], ["--dry-run"], ["--yes", "--json"]]) {
    const f = fakeIo(state);
    assert.equal(await tidyCommand(args, f.io, depsAt(root)), 0, args.join(" "));
    assert.equal(existsSync(state), false, args.join(" "));
  }
  const f = fakeIo(state);
  await tidyCommand([], f.io, depsAt(root));
  assert.match(f.out(), /Nothing to tidy: t3sm's state folder does not exist yet/);
});

test("an empty state folder stays empty after tidy --yes (no lock, no journal left behind)", async () => {
  const root = tempDir("t3sm-tidy-cli-");
  const state = join(root, "state");
  mkdirSync(state);
  const f = fakeIo(state);
  assert.equal(await tidyCommand(["--yes"], f.io, depsAt(root)), 0);
  assert.deepEqual(readdirSync(state), []);
  assert.match(f.out(), /Nothing to tidy/);
});

test("on a terminal tidy asks; declining changes nothing", async () => {
  const s = setup();
  const before = snapshot(s.state);
  const asked: string[] = [];
  const f = fakeIo(s.state, { isTTY: true, prompt: async (q) => { asked.push(q); return "n"; } });
  assert.equal(await tidyCommand([], f.io, s.deps), 0);
  assert.equal(asked.length, 1);
  assert.match(f.out() + asked.join(""), /Tidy now\?/);
  assert.match(f.out(), /Nothing changed/);
  assert.deepEqual(snapshot(s.state), before);
});

test("on a terminal tidy asks; answering yes removes the old folders and folds the journal", async () => {
  const s = setup();
  const before = readFileSync(s.journal, "utf8");
  const asked: string[] = [];
  const f = fakeIo(s.state, { isTTY: true, prompt: async (q) => { asked.push(q); return "yes"; } });
  assert.equal(await tidyCommand([], f.io, s.deps), 0, f.err());
  assert.equal(asked.length, 1);
  assert.deepEqual(runsLeft(s.state), newest20);
  assert.match(f.out(), /Removed 5 run folders/);
  assert.match(f.out(), /Folded 1 run \(2 entries\) out of the journal/);
  assert.equal(backups(s.state).length, 1);
  assert.ok(readFileSync(join(s.state, backups(s.state)[0]!), "utf8").startsWith(before));
  assert.equal(existsSync(join(s.state, "lock")), false);
});

test("a run-named entry that is a file is said to be not a real folder, never a link", async () => {
  const s = setup({ files: 3 });
  writeFileSync(join(s.state, "runs", "20260801-120000-bb01"), "x");
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run"], f.io, s.deps), 0);
  const text = f.out().replace(/\n\s*/g, " ");
  assert.match(text, /1 run-named entry is not a real folder/);
  assert.doesNotMatch(text, /\blinks?\b/i);
});

test("an elevated shell gets one warning when tidy writes, none for a preview; never a refusal", async () => {
  const s = setup({ files: 3 });
  resetElevatedWarning();
  const d = fakeIo(s.state);
  assert.equal(await tidyCommand(["--dry-run"], d.io, { ...s.deps, elevated: async () => true }), 0);
  assert.doesNotMatch(d.err(), /Administrator/);
  const f = fakeIo(s.state);
  assert.equal(await tidyCommand(["--yes"], f.io, { ...s.deps, elevated: async () => true }), 0);
  assert.match(f.err(), /Running as Administrator: tidy/);
  assert.deepEqual(runsLeft(s.state), newest20);
  resetElevatedWarning();
});

test("tidy: an unknown option, or --dry-run with --yes: exit 2, nothing changed", async () => {
  const s = setup({ files: 3 });
  const before = snapshot(s.state);
  for (const args of [["--nope"], ["--dry-run", "--yes"], ["--older-than", "30"]]) {
    const f = fakeIo(s.state);
    assert.equal(await tidyCommand(args, f.io, s.deps), 2, args.join(" "));
  }
  const m = fakeIo(s.state);
  assert.equal(await main(["tidy", "--nope"], m.io), 2);
  assert.match(m.err(), /Unknown option: --nope/);
  assert.deepEqual(snapshot(s.state), before);
});

test("tidy --help in English and Portuguese", async () => {
  const s = setup({ folders: 0, files: 3 });
  const en = fakeIo(s.state);
  assert.equal(await main(["tidy", "--help"], en.io), 0);
  const e = en.out().replace(/\n\s*/g, " ");
  assert.match(e, /Usage: t3sm tidy/);
  assert.match(e, /t3sm runs/);
  assert.match(e, /rollback/);
  assert.match(e, /OneDrive/);
  assert.match(e, /t3sm help tidy/);
  const pt = fakeIo(s.state, { env: { T3SM_HOME: s.state, LANG: "pt_PT.UTF-8" } });
  assert.equal(await main(["tidy", "--help"], pt.io), 0);
  assert.match(pt.out(), /Uso: t3sm tidy/);
  assert.match(pt.out().replace(/\n\s*/g, " "), /OneDrive/);
  assert.match(pt.out().replace(/\n\s*/g, " "), /t3sm help tidy/);
});

test("t3sm tidy --dry-run through main, in Portuguese", async () => {
  const s = setup();
  const f = fakeIo(s.state, { env: { T3SM_HOME: s.state, LANG: "pt_PT.UTF-8" } });
  assert.equal(await main(["tidy", "--dry-run"], f.io), 0);
  assert.match(f.out(), /Ensaio: nada foi alterado/);
  assert.deepEqual(runsLeft(s.state).length, 25);
});
