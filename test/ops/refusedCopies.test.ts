// Refused copies: the copies t3sm wrote (conversions, rehome copies) that T3 Code never took. Pure: journal entries
// built in code, threads as plain objects, `exists` a recording fake over a set of paths. Synthetic ids and paths.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newRunId, parseJournal } from "../../src/core/journal.ts";
import { ACTIVE_WINDOW_MS } from "../../src/core/activity.ts";
import type { HarnessId, JournalEntry } from "../../src/core/types.ts";
import type { T3Thread } from "../../src/t3/api.ts";
import { runIdTime } from "../../src/ops/runFolders.ts";
import {
  REFUSED_WINDOW_MS, UNFINISHED_RUN_GRACE_MS, copyFacts, findRefusedCopies, refusedRecord, refusedRecordOf, stillRefused,
  type Evidence, type Refused, type RefusedRecord,
} from "../../src/ops/refusedCopies.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const runAgo = (ms: number): string => newRunId(new Date(NOW - ms));
const iso = (t: number): string => new Date(t).toISOString();
const uid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const copyPath = (id: string): string => `C:/Users/demo/.claude/projects/C--work-demo/${id}.jsonl`;
const thread = (id: string, over: Partial<T3Thread> = {}): T3Thread => ({ id, projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", ...over });

type Written = Extract<JournalEntry, { t: "file-written" }>;
function written(runId: string, id: string, over: Partial<Written> & { harness?: HarnessId; nativeId?: string } = {}): Written {
  const { harness = "opencode", nativeId = "ses_1", ...rest } = over;
  return { t: "file-written", runId, path: copyPath(id), sha256: "0".repeat(64), mtimeMs: NOW - 3 * DAY,
    source: { harness, nativeId, updatedAt: iso(NOW - 3 * DAY), messageCount: 4 }, ...rest };
}
const start = (runId: string, command = `apply ${runId}`): JournalEntry => ({ t: "run-start", runId, at: iso(runIdTime(runId)!), command });
const end = (runId: string, at: string | number): JournalEntry => ({ t: "run-end", runId, at: typeof at === "number" ? iso(at) : at, status: "ok" });

/** A run started `ago` before NOW that wrote `body`, ended `endedAgo` before NOW (null: no run-end). */
function aRun(ago: number, endedAgo: number | null, body: (runId: string) => JournalEntry[], command?: string): { runId: string; entries: JournalEntry[] } {
  const runId = runAgo(ago);
  const entries = [start(runId, command), ...body(runId), ...(endedAgo === null ? [] : [end(runId, NOW - endedAgo)])];
  return { runId, entries };
}

function fakeExists(present: Iterable<string>): { calls: string[]; exists: (p: string) => Promise<boolean> } {
  const set = new Set(present);
  const calls: string[] = [];
  return { calls, exists: async (p) => { calls.push(p); return set.has(p); } };
}
const pathsOf = (entries: readonly JournalEntry[]): string[] => entries.flatMap((e) => (e.t === "file-written" ? [e.path] : []));

interface Look { threads?: T3Thread[]; deleted?: Set<string>; unread?: number; present?: string[]; platform?: NodeJS.Platform; now?: number; cwdOf?: (h: string, id: string) => string | null }
async function look(entries: readonly JournalEntry[], o: Look = {}): Promise<{ r: Refused; calls: string[] }> {
  const f = fakeExists(o.present ?? pathsOf(entries));
  const ev: Evidence = { threads: o.threads ?? [], deleted: o.deleted ?? new Set(), unread: o.unread ?? 0 };
  const r = await findRefusedCopies(copyFacts(entries, o.platform ?? "win32"), ev, { now: o.now ?? NOW, exists: f.exists, ...(o.cwdOf ? { cwdOf: o.cwdOf } : {}) });
  return { r, calls: f.calls };
}

test("refused copies: the windows are 30 days and a 6-hour grace for a run that never ended", () => {
  assert.equal(REFUSED_WINDOW_MS, 30 * DAY);
  assert.equal(UNFINISHED_RUN_GRACE_MS, 6 * HOUR);
});

// ---------- listed ----------
test("refused copies: a converted copy of a run that ended 2 days ago is listed, with its folder and the run's copy count", async () => {
  const a = uid(1);
  const b = uid(2);
  const { runId, entries } = aRun(2 * DAY + HOUR, 2 * DAY, (id) => [written(id, a), written(id, b, { harness: "codex", nativeId: "cx_9" })]);
  const cwdOf = (h: string, id: string): string | null => (h === "opencode" && id === "ses_1" ? "C:/work/demo" : null);
  const { r, calls } = await look(entries, { cwdOf });
  assert.equal(r.unread, 0);
  assert.deepEqual(r.copies.find((c) => c.copyId === a), {
    runId, path: copyPath(a), copyId: a, harness: "opencode", nativeId: "ses_1", rehomeCwd: null, datedAt: NOW - 2 * DAY, runCopies: 2, folder: "demo",
  });
  assert.deepEqual(r.copies.map((c) => [c.copyId, c.folder, c.runCopies]).sort(), [[a, "demo", 2], [b, null, 2]]);
  assert.equal(calls.length, 2);
});

test("refused copies: a rehome copy takes its folder from the original's folder", async () => {
  const id = uid(3);
  const { entries } = aRun(3 * DAY, 3 * DAY - HOUR, (run) => [written(run, id, {
    harness: "claude", nativeId: "1f0e0000-0000-4000-8000-000000000001",
    rehomeOf: { path: "C:/Users/x/.claude/projects/C--Users-x/1f0e0000-0000-4000-8000-000000000001.jsonl", nativeId: "1f0e0000-0000-4000-8000-000000000001", cwd: "C:/Users/x", size: 10, mtimeMs: 1 },
  })]);
  const { r } = await look(entries);
  assert.deepEqual(r.copies.map((c) => [c.copyId, c.harness, c.rehomeCwd, c.folder]), [[id, "claude", "C:/Users/x", "x"]]);
});

test("refused copies: a run with no run-end counts from its start plus the grace: 7 hours old is listed", async () => {
  const id = uid(4);
  const { runId, entries } = aRun(7 * HOUR, null, (run) => [written(run, id)]);
  const { r } = await look(entries);
  assert.deepEqual(r.copies.map((c) => c.copyId), [id]);
  assert.equal(r.copies[0]!.datedAt, runIdTime(runId)! + UNFINISHED_RUN_GRACE_MS - ACTIVE_WINDOW_MS);
});

test("refused copies: newest first", async () => {
  const older = aRun(5 * DAY, 5 * DAY - HOUR, (run) => [written(run, uid(5))]);
  const newer = aRun(1 * DAY, 1 * DAY - HOUR, (run) => [written(run, uid(6))]);
  const { r } = await look([...older.entries, ...newer.entries]);
  assert.deepEqual(r.copies.map((c) => c.copyId), [uid(6), uid(5)]);
});

// ---------- not listed ----------
/** One copy, ended 2 days ago: listed unless the variation keeps it out. */
function base(id: string, body: (runId: string) => JournalEntry[] = () => [], command?: string): { runId: string; entries: JournalEntry[] } {
  return aRun(2 * DAY + HOUR, 2 * DAY, (run) => [written(run, id), ...body(run)], command);
}

test("refused copies: the control copy is listed", async () => {
  const { r } = await look(base(uid(10)).entries);
  assert.deepEqual(r.copies.map((c) => c.copyId), [uid(10)]);
});

test("refused copies: a copy a T3 Code thread holds is not listed (import id, also archived; native id; remembered session ids)", async () => {
  const id = uid(11);
  const { entries } = base(id);
  for (const threads of [
    [thread(`import:claudeAgent:${id}`)],
    [thread(`import:claude-org:${id}`, { archived: true, instanceId: "claude-org" })],
    [thread("t3-own", { nativeSessionId: id })],
    [thread("t3-other", { sessionIds: ["aaaa", id] })],
  ]) {
    const { r, calls } = await look(entries, { threads });
    assert.deepEqual(r.copies, [], threads[0]!.id);
    assert.deepEqual(calls, [], "no file is checked for a held copy");
  }
});

test("refused copies: a copy proven deleted in T3 Code is not listed", async () => {
  const id = uid(12);
  const { r, calls } = await look(base(id).entries, { deleted: new Set([id]) });
  assert.deepEqual([r.copies, calls], [[], []]);
  // T3 Code names sessions as it pleases: an upper-case spelling of the id is the same session.
  const upper = await look(base(id).entries, { deleted: new Set([id.toUpperCase()]) });
  assert.deepEqual([upper.r.copies, upper.calls], [[], []]);
});

test("refused copies: a copy the journal says was imported is not listed, even with no thread listed now", async () => {
  const id = uid(13);
  const { entries } = base(id, (run) => [{ t: "imported", runId: run, harness: "opencode", nativeId: "ses_1", threadId: `import:claudeAgent:${id}`, source: { path: copyPath(id), size: 1, mtimeMs: 1 } }]);
  const { r, calls } = await look(entries);
  assert.deepEqual([r.copies, calls], [[], []]);
  assert.ok(copyFacts(entries, "win32").importedCopies.has(id));
});

test("refused copies: a copy whose file is gone is not listed (checked once)", async () => {
  const id = uid(14);
  const { r, calls } = await look(base(id).entries, { present: [] });
  assert.deepEqual(r.copies, []);
  assert.deepEqual(calls, [copyPath(id)]);
});

test("refused copies: a copy of a run that was rolled back is not listed", async () => {
  const id = uid(15);
  const { runId, entries } = base(id);
  const rb = runAgo(DAY);
  const all = [...entries, start(rb, `rollback ${runId}`), { t: "rolled-back", runId: rb, targetRunId: runId, at: iso(NOW - DAY) } as JournalEntry];
  const { r, calls } = await look(all);
  assert.deepEqual([r.copies, calls], [[], []]);
  assert.ok(copyFacts(all, "win32").rolledBack.has(runId));
});

test("refused copies: cloud pulls, merge revisions and follow revisions are not copies", async () => {
  const ids = [uid(16), uid(17), uid(18)];
  const { entries } = aRun(2 * DAY + HOUR, 2 * DAY, (run) => [
    written(run, ids[0]!, { cloudOf: { account: "a***@example.com", sessionId: "cse_1", lastEventAt: null, entries: 3 } }),
    written(run, ids[1]!, { harness: "claude", nativeId: uid(90), revisionOf: { harness: "claude", nativeId: uid(90) } }),
    written(run, ids[2]!, { harness: "claude", nativeId: uid(91), revisionOf: { harness: "claude", nativeId: uid(91) },
      rehomeOf: { path: "C:/Users/x/a.jsonl", nativeId: uid(91), cwd: "C:/Users/x", size: 1, mtimeMs: 1 } }),
  ]);
  const { r, calls } = await look(entries);
  assert.deepEqual([r.copies, calls], [[], []]);
  assert.deepEqual(copyFacts(entries, "win32").writes, []);
});

test("refused copies: a follow refresh rewrote the copy in that run: not a copy of that run (win32 matches a case-different spelling)", async () => {
  const id = uid(19);
  const follow = (path: string) => (run: string): JournalEntry[] => [{ t: "followed", runId: run, original: "C:/Users/x/o.jsonl", copy: path, oldThread: `import:claudeAgent:${id}`, newThread: null, mode: "refresh" }];
  const same = await look(base(id, follow(copyPath(id))).entries);
  assert.deepEqual([same.r.copies, same.calls], [[], []]);
  const upper = await look(base(id, follow(copyPath(id).toUpperCase())).entries, { platform: "win32" });
  assert.deepEqual(upper.r.copies, []);
  // Control: on Linux a case-different path is another file.
  const linux = await look(base(id, follow(copyPath(id).toUpperCase())).entries, { platform: "linux" });
  assert.deepEqual(linux.r.copies.map((c) => c.copyId), [id]);
});

test("refused copies: a recover run's copy is not listed", async () => {
  const id = uid(20);
  const { r, calls } = await look(base(id, () => [], "recover ses_1").entries);
  assert.deepEqual([r.copies, calls], [[], []]);
});

test("refused copies: a write cancelled by file-write-aborted is not listed; an abort of another run cancels nothing", async () => {
  const id = uid(21);
  const aborted = base(id, (run) => [{ t: "file-write-aborted", runId: run, path: copyPath(id) }]);
  const a = await look(aborted.entries);
  assert.deepEqual([a.r.copies, a.calls], [[], []]);
  const other = base(id);
  const b = await look([...other.entries, { t: "file-write-aborted", runId: runAgo(HOUR), path: copyPath(id) }]);
  assert.deepEqual(b.r.copies.map((c) => c.copyId), [id]);
});

test("refused copies: too young, unfinished, unreadable or future run times are not listed", async () => {
  const id = uid(22);
  const cases: [string, JournalEntry[]][] = [
    ["ended 9 minutes ago", aRun(HOUR, 9 * MIN, (run) => [written(run, id)]).entries],
    ["started 2 hours ago, no run-end", aRun(2 * HOUR, null, (run) => [written(run, id)]).entries],
    ["started 2 hours ago, run-end at garbage", (() => { const r = aRun(2 * HOUR, null, (run) => [written(run, id)]); return [...r.entries, end(r.runId, "garbage")]; })()],
    ["run id 1 hour in the future", aRun(-HOUR, null, (run) => [written(run, id)]).entries],
    ["run id 1 hour in the future, run-end 2 days ago", aRun(-HOUR, 2 * DAY, (run) => [written(run, id)]).entries],
    ["run-end 5 minutes in the future", aRun(HOUR, -5 * MIN, (run) => [written(run, id)]).entries],
    ["run id 31 days old", aRun(31 * DAY, 31 * DAY - HOUR, (run) => [written(run, id)]).entries],
  ];
  for (const [what, entries] of cases) {
    const { r, calls } = await look(entries);
    assert.deepEqual([r.copies, calls], [[], []], what);
  }
});

test("refused copies: a file whose name is not a session uuid is not a copy; a run id that does not parse skips the copy", async () => {
  const { entries } = aRun(2 * DAY + HOUR, 2 * DAY, (run) => [{ ...written(run, uid(23)), path: "C:/Users/demo/.claude/projects/C--work-demo/notes.jsonl" }]);
  assert.deepEqual((await look(entries)).r.copies, []);
  const odd: JournalEntry[] = [written("r0", uid(24)), end("r0", NOW - 2 * DAY)];
  assert.deepEqual(copyFacts(odd, "win32").writes, []);
});

// ---------- incomplete evidence ----------
test("refused copies: T3 Code threads not read still return the candidates, with the count", async () => {
  const id = uid(25);
  const { r } = await look(base(id).entries, { unread: 3 });
  assert.deepEqual([r.copies.map((c) => c.copyId), r.unread], [[id], 3]);
});

// ---------- damaged journal ----------
test("refused copies: a damaged journal (a line cut in the middle, a torn last line) never throws; a copy whose rollback line is lost and whose file is gone is not listed", async () => {
  const lost = base(uid(26));
  const kept = aRun(4 * DAY, 4 * DAY - HOUR, (run) => [written(run, uid(27))]);
  const rb = runAgo(DAY);
  const rbLine = JSON.stringify({ t: "rolled-back", runId: rb, targetRunId: lost.runId, at: iso(NOW - DAY) });
  const text = [
    ...lost.entries.map((e) => JSON.stringify(e)),
    ...kept.entries.map((e) => JSON.stringify(e)),
    JSON.stringify(start(rb, `rollback ${lost.runId}`)),
    rbLine.slice(0, 25),
  ].join("\n") + "\n" + JSON.stringify(end(rb, NOW - DAY)).slice(0, 30);
  const parsed = parseJournal(text);
  assert.equal(parsed.corrupt, 1);
  assert.equal(parsed.tornTail, true);
  const { r } = await look(parsed.entries, { present: [copyPath(uid(27))] });
  assert.deepEqual(r.copies.map((c) => c.copyId), [uid(27)]);
});

// ---------- performance ----------
test("refused copies: 10,000 noise entries and one refused copy: one result, one file check, entries in (never the journal text)", async () => {
  const entries: JournalEntry[] = [];
  const threads: T3Thread[] = [];
  const old = runAgo(3 * DAY);
  for (let n = 0; n < 2_500; n++) {
    const run = `${old.slice(0, 15)}-${(n % 65536).toString(16).padStart(4, "0")}`;
    const id = uid(1_000 + n);
    entries.push({ t: "run-start", runId: run, at: iso(NOW - 3 * DAY), command: `sync ${run}` });
    entries.push({ t: "mtime-bump", runId: run, files: [{ path: `C:/x/${n}.jsonl`, atimeMs: 1, mtimeMs: 1, targetMtimeMs: 2 }] });
    entries.push(written(run, id));
    entries.push({ t: "imported", runId: run, harness: "claude", nativeId: uid(50_000 + n), threadId: `import:claudeAgent:${uid(50_000 + n)}`, source: { path: `C:/x/${n}.jsonl`, size: 1, mtimeMs: 1 } });
    threads.push(thread(`import:claudeAgent:${id}`));
  }
  const refused = base(uid(99_999));
  const all = [...entries, ...refused.entries];
  assert.ok(entries.length >= 10_000);
  const { r, calls } = await look(all, { threads });
  assert.deepEqual(r.copies.map((c) => c.copyId), [uid(99_999)]);
  assert.equal(calls.length, 1);
});

// ---------- one path, several runs ----------
test("refused copies: a path written by several runs counts once, by its latest write; each run counts only the copies it still owns", async () => {
  const shared = uid(60);
  const older = aRun(4 * DAY, 4 * DAY - HOUR, (run) => [written(run, shared), written(run, uid(61))]);
  const newer = aRun(2 * DAY + HOUR, 2 * DAY, (run) => [written(run, shared, { nativeId: "ses_2" })]);
  const { r, calls } = await look([...older.entries, ...newer.entries]);
  assert.deepEqual(r.copies.map((c) => [c.copyId, c.runId, c.nativeId, c.runCopies]), [[shared, newer.runId, "ses_2", 1], [uid(61), older.runId, "ses_1", 1]]);
  assert.equal(calls.filter((p) => p === copyPath(shared)).length, 1, "one file check for the shared path");
});

test("refused copies: a later write of the same path by a recover run, or by a run rolled back since, leaves the earlier write standing", async () => {
  const shared = uid(62);
  const older = aRun(4 * DAY, 4 * DAY - HOUR, (run) => [written(run, shared)]);
  const recovered = aRun(2 * DAY + HOUR, 2 * DAY, (run) => [written(run, shared, { nativeId: "ses_2" })], "recover ses_2");
  const viaRecover = await look([...older.entries, ...recovered.entries]);
  assert.deepEqual(viaRecover.r.copies.map((c) => [c.copyId, c.runId, c.nativeId]), [[shared, older.runId, "ses_1"]]);

  const later = aRun(2 * DAY + HOUR, 2 * DAY, (run) => [written(run, shared, { nativeId: "ses_2" })]);
  const rb = runAgo(DAY);
  const rolled = [...older.entries, ...later.entries, start(rb, `rollback ${later.runId}`), { t: "rolled-back", runId: rb, targetRunId: later.runId, at: iso(NOW - DAY) } as JournalEntry];
  const viaRollback = await look(rolled);
  assert.deepEqual(viaRollback.r.copies.map((c) => [c.copyId, c.runId, c.nativeId]), [[shared, older.runId, "ses_1"]]);
});

test("refused copies: a thread naming the copy in upper case (native id or a remembered id) holds it", async () => {
  const id = uid(63);
  const { entries } = base(id);
  for (const threads of [[thread("t3-own", { nativeSessionId: id.toUpperCase() })], [thread("t3-other", { sessionIds: ["aaaa", id.toUpperCase()] })]]) {
    const { r, calls } = await look(entries, { threads });
    assert.deepEqual([r.copies, calls], [[], []], threads[0]!.id);
  }
});

// ---------- records ----------
async function twoRefused(): Promise<Refused> {
  const { entries } = aRun(2 * DAY + HOUR, 2 * DAY, (run) => [
    written(run, uid(30)),
    written(run, uid(31), { harness: "claude", nativeId: uid(92), rehomeOf: { path: "C:\\Users\\x\\a.jsonl", nativeId: uid(92), cwd: "C:\\Users\\x", size: 1, mtimeMs: 1 } }),
  ]);
  return (await look(entries, { unread: 2, cwdOf: (h) => (h === "opencode" ? "C:/work/demo" : null) })).r;
}

test("refused copies: the record survives JSON and holds no path", async () => {
  const r = await twoRefused();
  assert.equal(r.copies.length, 2);
  const rec = refusedRecord(r);
  const json = JSON.stringify(rec);
  assert.doesNotMatch(json, /[/\\]/);
  assert.deepEqual(refusedRecordOf(JSON.parse(json)), rec);
  assert.deepEqual(rec.copies.map((c) => Object.keys(c).sort()), [["copyId", "folder", "harness", "nativeId", "runId"], ["copyId", "folder", "harness", "nativeId", "runId"]]);
  assert.equal(rec.unread, 2);
});

test("refused copies: refusedRecordOf is strict: a bad entry is dropped, a bad shape is undefined", async () => {
  const rec = refusedRecord(await twoRefused());
  const raw = JSON.parse(JSON.stringify(rec)) as { copies: Record<string, unknown>[]; unread: number };
  delete raw.copies[0]!["copyId"];
  raw.copies[1]!["path"] = "C:/Users/demo/secret.jsonl";
  const back = refusedRecordOf(raw);
  assert.deepEqual(back, { copies: [rec.copies[1]], unread: rec.unread });
  assert.equal(refusedRecordOf("x"), undefined);
  assert.equal(refusedRecordOf(null), undefined);
  assert.equal(refusedRecordOf({ copies: "x", unread: 0 }), undefined);
  assert.equal(refusedRecordOf({ copies: [], unread: -1 }), undefined);
  assert.equal(refusedRecordOf({ copies: [], unread: 1.5 }), undefined);
  assert.deepEqual(refusedRecordOf({ copies: [42, { harness: "opencode", nativeId: "s", folder: 3, copyId: uid(1), runId: runAgo(DAY) }], unread: 0 }), { copies: [], unread: 0 });
});

test("refused copies: refusedRecordOf drops an unknown agent, and a folder or session id holding a path separator", () => {
  const good = { harness: "opencode", nativeId: "ses_1", folder: "demo", copyId: uid(70), runId: runAgo(DAY) };
  const read = (over: object) => refusedRecordOf({ copies: [good, { ...good, copyId: uid(71), ...over }], unread: 0 })!.copies;
  assert.deepEqual(read({}).length, 2, "control: both read");
  for (const [what, over] of [
    ["an unknown agent", { harness: "cursor" }],
    ["a folder with /", { folder: "work/demo" }],
    ["a folder with \\", { folder: "work\\demo" }],
    ["a session id with /", { nativeId: "../ses_1" }],
    ["a session id with \\", { nativeId: "a\\b" }],
  ] as const) {
    assert.deepEqual(read(over), [good], what);
  }
  assert.deepEqual(read({ folder: null }).map((c) => c.folder), ["demo", null], "a null folder stays");
  for (const harness of ["claude", "codex", "pi", "opencode"]) assert.equal(read({ harness }).length, 2, harness);
});

test("refused copies: stillRefused drops a copy rolled back since, imported since, or whose run is now over 30 days old", () => {
  const rolled = runAgo(2 * DAY);
  const imported = runAgo(3 * DAY);
  const aged = runAgo(31 * DAY);
  const stays = runAgo(4 * DAY);
  const seen = (runId: string, copyId: string) => ({ harness: "opencode", nativeId: "ses_1", folder: "demo", copyId, runId });
  const rec: RefusedRecord = { copies: [seen(rolled, uid(40)), seen(imported, uid(41)), seen(aged, uid(42)), seen(stays, uid(43))], unread: 1 };
  const later = runAgo(HOUR);
  const facts = copyFacts([
    { t: "rolled-back", runId: later, targetRunId: rolled, at: iso(NOW - HOUR) },
    { t: "imported", runId: later, harness: "opencode", nativeId: "ses_1", threadId: `import:claudeAgent:${uid(41)}`, source: { path: copyPath(uid(41)), size: 1, mtimeMs: 1 } },
  ], "win32");
  assert.deepEqual(stillRefused(rec, facts, NOW), { copies: [seen(stays, uid(43))], unread: 1 });
});
