// heldThreads (spec 2026-12-04, sections 1 to 5 and amendments A to C): which threads are read, what is remembered and
// when a deletion counts as proven. Also the companion of safety invariant 14: a thread detail that cannot be decoded
// never aborts. Synthetic ids, temp state folders, the fake T3 Code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSIONS_FILE, loadSessionMemory, saveSessionMemory } from "../../src/core/t3Sessions.ts";
import { DETAIL_CONCURRENCY, FAILED_BACKOFF_MS, SAVE_EVERY, UNATTENDED_DETAIL_LIMIT, UNREACHABLE_STOP, heldThreads, type HeldOptions } from "../../src/ops/threadSessions.ts";
import type { T3Api, T3Thread, ThreadSessionsRead } from "../../src/t3/api.ts";
import { T3AuthError } from "../../src/t3/errors.ts";
import { fakeT3, tempHome, type FakeT3 } from "../apply/fake-t3.ts";

const ENV = "env-test";
const CLAUDE: ReadonlySet<string> = new Set(["claudeAgent", "claude-org"]);
const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";

function thr(id: string, extra: Partial<T3Thread> = {}): T3Thread {
  return { id, projectId: "p1", instanceId: "claudeAgent", archived: false, title: "t", changedAt: AT, ...extra };
}
const many = (n: number): T3Thread[] => Array.from({ length: n }, (_, i) => thr(`t${i}`));

/** The options of a test; each call adds its own `listedAt`. */
type Opts = Omit<HeldOptions, "listedAt">;

/** Options on a fresh temp state folder; `now` counts up from 1000. */
function opts(extra: Partial<Opts> = {}): Opts {
  let tick = 1000;
  return { dir: tempHome().state, now: () => tick++, claudeInstances: CLAUDE, save: true, ...extra };
}

/** One call, with the detail requests it made. The listing starts now, unless `listedAt` says it started earlier. */
async function run(f: FakeT3, threads: T3Thread[], o: Opts, listedAt: number = o.now()) {
  f.detailCalls.length = 0;
  const held = await heldThreads(f.api, threads, { ...o, listedAt });
  return { ...held, calls: [...f.detailCalls] };
}

const idsOf = (threads: T3Thread[], id: string): string[] | undefined => {
  const found = threads.find((t) => t.id === id)?.sessionIds;
  return found === undefined ? undefined : [...found].sort();
};

test("the limits", () => {
  assert.deepEqual([UNATTENDED_DETAIL_LIMIT, SAVE_EVERY, UNREACHABLE_STOP, FAILED_BACKOFF_MS], [100, 10, 5, 24 * 60 * 60 * 1000]);
  assert.equal(DETAIL_CONCURRENCY, 4);
});

test("reads own claude threads, active and archived; no import: thread of one agent, no other driver", async () => {
  const f = fakeT3();
  const threads = [
    thr("t1"),
    thr("t2", { instanceId: "claude-org", archived: true }),
    thr("import:claudeAgent:s1"),
    thr("import:claudeAgent:s2", { instanceHistory: ["claudeAgent"] }),
    thr("t3", { instanceId: "codex" }),
    thr("import:codex:s3", { instanceId: "codex", instanceHistory: ["codex", "codex-2"] }),
  ];
  const r = await run(f, threads, opts());
  assert.deepEqual(r.calls, ["t1", "t2"]);
  assert.equal(r.read, 2);
  assert.equal(r.unread, 0);
  assert.equal(r.unreadable, 0);
  assert.deepEqual(f.calls, [], "detail reads are not writes");
});

test("an imported thread that changed agent is read", async () => {
  const f = fakeT3();
  f.details.set("import:claudeAgent:s1", ["A", "B"]);
  const threads = [
    thr("import:claudeAgent:s1", { instanceId: "claude-org", instanceHistory: ["claudeAgent", "claude-org"] }),
    thr("import:claudeAgent:s2", { instanceHistory: ["claudeAgent"] }),
  ];
  const r = await run(f, threads, opts());
  assert.deepEqual(r.calls, ["import:claudeAgent:s1"]);
  assert.deepEqual(idsOf(r.threads, "import:claudeAgent:s1"), ["A", "B"]);
  assert.equal(idsOf(r.threads, "import:claudeAgent:s2"), undefined);
});

test("a second call reads only new or changed threads", async () => {
  const f = fakeT3();
  const o = opts();
  await run(f, [thr("t1"), thr("t2"), thr("t4", { changedAt: undefined })], o);
  const r = await run(f, [thr("t1"), thr("t2", { changedAt: LATER }), thr("t3"), thr("t4", { changedAt: undefined })], o);
  // t4: the list gives no change time, so nothing shows it did not change.
  assert.deepEqual(r.calls, ["t2", "t4", "t3"]);
  assert.equal(r.unread, 0);
});

test("a thread with no provider thread is never requested and counts as read", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  const quiet = thr("t2", { hasProviderThread: false, changedAt: undefined });
  const r = await run(f, [quiet], o);
  assert.deepEqual(r.calls, []);
  assert.equal(r.read, 0);
  assert.equal(r.unread, 0);
  assert.deepEqual(r.deleted, new Set(["A"]));
  const saved = (await loadSessionMemory(o.dir, ENV)).threads["t2"]!;
  assert.deepEqual({ changedAt: saved.changedAt, sessions: saved.sessions, failed: saved.failed }, { changedAt: null, sessions: [], failed: undefined });
  // It takes no place under the limit.
  const limited = await run(f, [thr("t3", { hasProviderThread: false }), thr("t4")], { ...o, limit: 1 });
  assert.deepEqual(limited.calls, ["t4"]);
  assert.equal(limited.unread, 0);
});

test("a thread that gains a provider thread and changed is requested", async () => {
  const f = fakeT3();
  const o = opts();
  const first = await run(f, [thr("t1", { hasProviderThread: false })], o);
  assert.deepEqual(first.calls, []);
  f.details.set("t1", ["A"]);
  const second = await run(f, [thr("t1", { hasProviderThread: true, changedAt: LATER })], o);
  assert.deepEqual(second.calls, ["t1"]);
  assert.deepEqual(idsOf(second.threads, "t1"), ["A"]);
  // Ids already recorded stay, also when the list later says it has no provider thread.
  const third = await run(f, [thr("t1", { hasProviderThread: false, changedAt: "2026-01-03T00:00:00.000Z" })], o);
  assert.deepEqual(third.calls, []);
  assert.deepEqual(idsOf(third.threads, "t1"), ["A"]);
  assert.deepEqual((await loadSessionMemory(o.dir, ENV)).threads["t1"]!.sessions, ["A"]);
});

test("a thread switched away from Claude is still read; one that never ran Claude is not", async () => {
  const f = fakeT3();
  f.details.set("t1", ["A"]);
  const threads = [
    thr("t1", { instanceId: "codex", instanceHistory: ["claudeAgent", "codex"] }),
    thr("t2", { instanceId: "codex", instanceHistory: ["codex"] }),
  ];
  const r = await run(f, threads, opts());
  assert.deepEqual(r.calls, ["t1"]);
  assert.deepEqual(idsOf(r.threads, "t1"), ["A"]);
});

test("ids once seen stay", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  f.details.set("t1", ["B"]);
  const r = await run(f, [thr("t1", { changedAt: LATER })], o);
  assert.deepEqual(r.calls, ["t1"]);
  assert.deepEqual(idsOf(r.threads, "t1"), ["A", "B"]);
  assert.deepEqual(r.deleted, new Set());
});

test("the limit leaves the rest unread and proves nothing", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  const progress: [number, number][] = [];
  const r = await run(f, [thr("t2"), thr("t3")], { ...o, limit: 1, onProgress: (done, total) => progress.push([done, total]) });
  assert.deepEqual(r.calls, ["t2"]);
  assert.equal(r.read, 1);
  assert.equal(r.unread, 1);
  assert.equal(r.unreadable, 0);
  assert.deepEqual(r.deleted, new Set());
  assert.deepEqual(progress, [[1, 1]]);
  const rest = await run(f, [thr("t2"), thr("t3")], o);
  assert.deepEqual(rest.calls, ["t3"]);
  assert.deepEqual(rest.deleted, new Set(["A"]));
});

test("proven deleted needs the thread gone and every listed own thread read", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  f.details.set("t2", ["B"]);
  const both = await run(f, [thr("t1"), thr("t2")], o);
  assert.deepEqual(both.deleted, new Set());
  const gone = await run(f, [thr("t2")], o);
  assert.deepEqual(gone.deleted, new Set(["A"]));
  // A thread that changed since it was read may name the session now.
  const stale = await run(f, [thr("t2", { changedAt: LATER })], { ...o, limit: 0 });
  assert.equal(stale.unread, 1);
  assert.deepEqual(stale.deleted, new Set());
  f.details.set("t3", "http");
  const failing = await run(f, [thr("t2"), thr("t3")], o);
  assert.equal(failing.unread, 1);
  assert.deepEqual(failing.deleted, new Set());
});

test("two threads name one session and one is deleted: not proven", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A", "B"]);
  f.details.set("t2", ["B"]);
  await run(f, [thr("t1"), thr("t2")], o);
  const r = await run(f, [thr("t2")], o);
  assert.deepEqual(r.deleted, new Set(["A"]));
});

test("a session a listed thread still holds in the list is not proven deleted", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A", "B"]);
  await run(f, [thr("t1")], o);
  // An imported thread of one agent is never read: only the list says it holds A.
  const r = await run(f, [thr("import:claudeAgent:s1", { nativeSessionId: "A" })], o);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.deleted, new Set(["B"]));
});

test("a listed thread of another agent is not gone", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  const r = await run(f, [thr("t1", { instanceId: "codex", instanceHistory: ["codex"], changedAt: LATER })], o);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.deleted, new Set());
  assert.deepEqual(idsOf(r.threads, "t1"), ["A"]);
});

test("an entry another run read after the listing started is not shown gone by it", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  f.details.set("t2", ["B"]);
  await run(f, [thr("t1"), thr("t2")], o);
  const listedAt = o.now();
  // Another run lists later, finds a new thread, reads it and saves it before this call loads the memory.
  f.details.set("t9", ["N"]);
  await run(f, [thr("t1"), thr("t2"), thr("t9")], o);
  // Read in the same millisecond as the listing started: the list shows nothing about it either.
  await saveSessionMemory(o.dir, { environmentId: ENV, threads: { t8: { changedAt: AT, readAt: listedAt, sessions: ["M"] } } });
  const r = await run(f, [thr("t1")], o, listedAt);
  assert.deepEqual(r.deleted, new Set(["B"]), "t2 was read before the listing started: it is gone");
  assert.deepEqual(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).sort(), ["t1", "t2", "t8", "t9"]);
});

test("entries read after the listing started do not count towards a reset", async () => {
  const f = fakeT3();
  const o = opts();
  const before = many(21);
  for (const t of before) f.details.set(t.id, [`s-${t.id}`]);
  await run(f, before, o);
  const listedAt = o.now();
  const added = Array.from({ length: 5 }, (_, i) => thr(`new${i}`));
  for (const t of added) f.details.set(t.id, [`s-${t.id}`]);
  await run(f, [...before, ...added], o);
  // The stale list misses 20 older entries, which is not yet a reset, and the 5 newer ones.
  const r = await run(f, before.slice(0, 1), o, listedAt);
  assert.equal(r.reset, 0);
  assert.deepEqual(r.deleted, new Set(before.slice(1).map((t) => `s-${t.id}`)));
  assert.equal(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).length, 26);
});

test("another environmentId discards the memory", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  f.api.environmentId = "env-other";
  const empty = await run(f, [], o);
  assert.deepEqual(empty.deleted, new Set());
  assert.equal(empty.reset, 0);
  const again = await run(f, [thr("t1")], o);
  assert.deepEqual(again.calls, ["t1"]);
  assert.deepEqual((await loadSessionMemory(o.dir, "env-other")).threads["t1"]!.sessions, ["A"]);
});

test("a reset by share drops entries and proves nothing", async () => {
  const f = fakeT3();
  const o = opts();
  const all = many(30);
  for (const t of all) f.details.set(t.id, [`s-${t.id}`]);
  await run(f, all, o);
  const left = all.slice(26);
  const preview = await run(f, left, { ...o, save: false });
  assert.equal(preview.reset, 26);
  assert.deepEqual(preview.deleted, new Set());
  assert.equal(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).length, 30, "a preview drops nothing from the file");
  const r = await run(f, left, o);
  assert.equal(r.reset, 26);
  assert.deepEqual(r.deleted, new Set());
  assert.deepEqual(r.calls, []);
  assert.deepEqual(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).sort(), ["t26", "t27", "t28", "t29"]);
  const next = await run(f, left, o);
  assert.equal(next.reset, 0);
  assert.deepEqual(next.deleted, new Set());
});

test("an undecodable detail leaves the thread unread and does not abort", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("gone", ["G"]);
  await run(f, [thr("gone")], o);
  f.details.set("t1", ["A"]);
  f.details.set("t2", "shape");
  f.details.set("t3", ["C"]);
  const r = await run(f, [thr("t1"), thr("t2"), thr("t3")], o);
  assert.deepEqual(r.calls, ["t1", "t2", "t3"]);
  assert.equal(r.unread, 1);
  assert.equal(r.unreadable, 1);
  assert.deepEqual(r.deleted, new Set(), "an unread thread proves nothing");
  assert.deepEqual(idsOf(r.threads, "t1"), ["A"]);
  assert.equal(idsOf(r.threads, "t2"), undefined);
  assert.deepEqual(idsOf(r.threads, "t3"), ["C"]);
  const saved = (await loadSessionMemory(o.dir, ENV)).threads["t2"]!;
  assert.deepEqual({ changedAt: saved.changedAt, sessions: saved.sessions, failed: saved.failed }, { changedAt: null, sessions: [], failed: true });
});

test("a failed re-read keeps the ids seen before", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  f.details.set("t1", "too-large");
  const r = await run(f, [thr("t1", { changedAt: LATER })], o);
  assert.equal(r.unreadable, 1);
  assert.deepEqual(idsOf(r.threads, "t1"), ["A"]);
  const saved = (await loadSessionMemory(o.dir, ENV)).threads["t1"]!;
  assert.deepEqual({ changedAt: saved.changedAt, sessions: saved.sessions, failed: saved.failed }, { changedAt: null, sessions: ["A"], failed: true });
  // Back at the change time it was once read at: still unread until a read answers.
  f.details.set("t1", ["B"]);
  const back = await run(f, [thr("t1")], o);
  assert.deepEqual(back.calls, ["t1"]);
  assert.deepEqual(idsOf(back.threads, "t1"), ["A", "B"]);
  assert.equal((await loadSessionMemory(o.dir, ENV)).threads["t1"]!.failed, undefined);
});

test("gone between list and read: unread, not counted unreadable", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t0", ["Z"]);
  await run(f, [thr("t0")], o);
  f.details.set("t1", "gone");
  const r = await run(f, [thr("t1")], o);
  assert.deepEqual(r.calls, ["t1"]);
  assert.equal(r.read, 1);
  assert.equal(r.unread, 1);
  assert.equal(r.unreadable, 0);
  assert.deepEqual(r.deleted, new Set());
  assert.equal((await loadSessionMemory(o.dir, ENV)).threads["t1"], undefined);
});

test("one read that fails leaves that thread unread; the others are read", async () => {
  const f = fakeT3();
  f.details.set("t1", ["A"]);
  f.details.set("t2", "unreachable");
  f.details.set("t3", ["C"]);
  const r = await run(f, [thr("t1"), thr("t2"), thr("t3")], opts());
  assert.deepEqual(r.calls, ["t1", "t2", "t3"]);
  assert.equal(r.unread, 1);
  assert.equal(r.unreadable, 1);
  assert.deepEqual(idsOf(r.threads, "t3"), ["C"]);
});

test("a changed thread is read before one never tried; one that keeps failing comes last", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("bad", "http");
  await run(f, [thr("bad"), thr("old")], o);
  const list = [thr("bad"), thr("new"), thr("old", { changedAt: LATER })];
  const one = { ...o, limit: 1 };
  assert.deepEqual((await run(f, list, one)).calls, ["old"]);
  assert.deepEqual((await run(f, list, one)).calls, ["new"]);
  assert.deepEqual((await run(f, list, one)).calls, ["bad"]);
  assert.deepEqual((await run(f, list, one)).calls, ["bad"]);
});

test("limit 0 reads nothing and still attaches the remembered ids", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  const r = await run(f, [thr("t1", { changedAt: LATER }), thr("t2")], { ...o, limit: 0, save: false });
  assert.deepEqual(r.calls, []);
  assert.equal(r.read, 0);
  assert.equal(r.unread, 2);
  assert.deepEqual(idsOf(r.threads, "t1"), ["A"]);
});

test("one at a time, 5 unreachable reads in a row stop the reading", async () => {
  const f = fakeT3();
  const all = many(50);
  for (const t of all) f.details.set(t.id, "unreachable");
  const r = await run(f, all, opts({ concurrency: 1 }));
  assert.equal(r.calls.length, 5);
  assert.equal(r.read, 5);
  assert.equal(r.unread, 50);
  assert.equal(r.unreadable, 5);
});

test("any other result between unreachable reads starts the count again", async () => {
  const f = fakeT3();
  const all = many(20);
  for (const t of all) f.details.set(t.id, "unreachable");
  f.details.set("t4", []);
  f.details.set("t9", "http");
  f.details.set("t14", "gone");
  const r = await run(f, all, opts());
  assert.equal(r.calls.length, 20);
});

test("one at a time, the memory is saved every 10 reads", async () => {
  const f = fakeT3();
  const o = opts({ concurrency: 1 });
  let requests = 0;
  const savedAt: number[] = [];
  const api = {
    environmentId: ENV,
    threadSessions: async (id: string) => {
      // What a process killed during this request would leave behind.
      if (++requests === 25 || requests === 31) savedAt.push(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).length);
      return f.api.threadSessions(id);
    },
  };
  await heldThreads(api, many(40), { ...o, listedAt: o.now() });
  assert.deepEqual(savedAt, [20, 30]);
});

test("a first fill of 90 reads interrupted at the 80th keeps what it read, and the error is the one thrown", async () => {
  const f = fakeT3();
  const o = opts();
  let requests = 0;
  const api = {
    environmentId: ENV,
    threadSessions: async (id: string) => {
      if (++requests === 80) throw new T3AuthError("refusing to send credentials to a non-local origin");
      return f.api.threadSessions(id);
    },
  };
  await assert.rejects(heldThreads(api, many(90), { ...o, listedAt: o.now() }), T3AuthError);
  const kept = Object.keys((await loadSessionMemory(o.dir, ENV)).threads).length;
  assert.ok(kept >= 70, `kept ${kept}`);
  assert.equal(kept, 79, "the reads since the last interval are saved as the reading throws");
  // The next run asks only for the rest.
  const rest = await run(f, many(90), o);
  assert.equal(rest.calls.length, 11);
  assert.equal(rest.unread, 0);
});

test("a progress line that throws keeps what was read", async () => {
  const f = fakeT3();
  const o = opts();
  const boom = new Error("the terminal went away");
  const onProgress = (done: number): void => { if (done === 3) throw boom; };
  await assert.rejects(heldThreads(f.api, many(9), { ...o, onProgress, listedAt: o.now() }), (e) => e === boom);
  assert.equal(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).length, 3);
});

test("a save that throws while the reading throws does not mask the reading's error", async () => {
  const f = fakeT3();
  const o = opts();
  writeFileSync(o.dir, "a file where the state folder should be");
  let requests = 0;
  const api = {
    environmentId: ENV,
    threadSessions: async (id: string) => {
      if (++requests === 3) throw new T3AuthError("refusing to send credentials to a non-local origin");
      return f.api.threadSessions(id);
    },
  };
  await assert.rejects(heldThreads(api, many(5), { ...o, listedAt: o.now() }), T3AuthError);
});

test("deletions spread over many runs are never taken for a reset", async () => {
  const f = fakeT3();
  const o = opts();
  let threads = many(60);
  for (const t of threads) f.details.set(t.id, [`s-${t.id}`]);
  assert.equal((await run(f, threads, o)).unread, 0);
  // 3 more conversations deleted before each later run: no listing loses more than 3.
  for (let n = 1; n <= 7; n++) {
    threads = threads.slice(3);
    const r = await run(f, threads, o);
    assert.equal(r.reset, 0, `run ${n}`);
    assert.equal(r.deleted.size, 3 * n, `run ${n}`);
    assert.deepEqual(r.calls, [], `run ${n}`);
  }
  const saved = (await loadSessionMemory(o.dir, ENV)).threads;
  assert.equal(Object.keys(saved).length, 60, "nothing was dropped");
  assert.equal(Object.values(saved).filter((e) => e.gone).length, 21);
  // And a large drop in one listing, after all of those, is still a reset: 21 of the 39 left.
  const few = await run(f, threads.slice(21), o);
  assert.equal(few.reset, 21);
  assert.deepEqual(few.deleted, new Set(Array.from({ length: 21 }, (_, i) => `s-t${i}`)), "the earlier deletions stay proven");
});

test("30 of 60 remembered conversations missing from one listing is a reset", async () => {
  const f = fakeT3();
  const o = opts();
  const all = many(60);
  for (const t of all) f.details.set(t.id, [`s-${t.id}`]);
  await run(f, all, o);
  const r = await run(f, all.slice(30), o);
  assert.equal(r.reset, 30);
  assert.deepEqual(r.deleted, new Set());
  assert.equal(Object.keys((await loadSessionMemory(o.dir, ENV)).threads).length, 30);
});

test("the gone mark: set by a saving run only, cleared when the thread is listed again", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  f.details.set("t2", ["B"]);
  await run(f, [thr("t1"), thr("t2")], o);
  const mark = async (id: string) => (await loadSessionMemory(o.dir, ENV)).threads[id]?.gone;
  const file = join(o.dir, SESSIONS_FILE);
  const before = readFileSync(file, "utf8");
  const dry = await run(f, [thr("t2")], { ...o, save: false });
  assert.deepEqual(dry.deleted, new Set(["A"]));
  assert.equal(readFileSync(file, "utf8"), before, "a dry run writes no mark");
  const gone = await run(f, [thr("t2")], o);
  assert.deepEqual(gone.deleted, new Set(["A"]));
  assert.deepEqual([await mark("t1"), await mark("t2")], [true, undefined]);
  // Listed again (an archive list that came back, or another agent now): not gone, whatever its agent.
  const back = await run(f, [thr("t1", { instanceId: "codex", instanceHistory: ["codex"] }), thr("t2")], o);
  assert.deepEqual(back.deleted, new Set());
  assert.deepEqual(back.calls, []);
  assert.equal(await mark("t1"), undefined);
  assert.deepEqual((await loadSessionMemory(o.dir, ENV)).threads["t1"]!.sessions, ["A"]);
});

test("an older listing never clears a gone mark a newer listing set meanwhile", async () => {
  const o = opts();
  const seed = fakeT3();
  await run(seed, [thr("t1")], o);
  // Run A lists t1 and t2, then reads t2. Meanwhile run B, whose listing started later and lacks t1, saves.
  const newer = fakeT3();
  const api = {
    environmentId: ENV,
    threadSessions: async (id: string): Promise<ThreadSessionsRead> => {
      await heldThreads(newer.api, [thr("t2")], { ...o, listedAt: o.now() });
      assert.equal((await loadSessionMemory(o.dir, ENV)).threads["t1"]?.gone, true, "B marked it");
      return seed.api.threadSessions(id);
    },
  };
  await heldThreads(api, [thr("t1"), thr("t2")], { ...o, listedAt: o.now() - 10 });
  assert.equal((await loadSessionMemory(o.dir, ENV)).threads["t1"]?.gone, true, "A's older listing leaves B's mark");
  // A listing newer than B's that has t1 clears it.
  await run(seed, [thr("t1"), thr("t2")], o);
  assert.equal((await loadSessionMemory(o.dir, ENV)).threads["t1"]?.gone, undefined);
});

test("an entry read since the listing started is never marked gone", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  const listedAt = o.now();
  f.details.set("t9", ["N"]);
  await run(f, [thr("t1"), thr("t9")], o);
  await saveSessionMemory(o.dir, { environmentId: ENV, threads: { t8: { changedAt: AT, readAt: listedAt, sessions: ["M"] } } });
  // This run's older listing has neither t9 nor t8, and t1 was deleted before it.
  await run(f, [], o, listedAt);
  const saved = (await loadSessionMemory(o.dir, ENV)).threads;
  assert.deepEqual([saved["t1"]?.gone, saved["t8"]?.gone, saved["t9"]?.gone], [true, undefined, undefined]);
});

test("a detail that does not decode or is too large is not requested again until the thread changes or a day passes", async () => {
  const f = fakeT3();
  let clock = 1_000_000;
  const o = opts({ now: () => clock++ });
  f.details.set("ok", ["A"]);
  f.details.set("bad", "shape");
  f.details.set("big", "too-large");
  f.details.set("net", "http");
  f.details.set("off", "unreachable");
  const list = [thr("ok"), thr("bad"), thr("big"), thr("net"), thr("off")];
  const first = await run(f, list, o);
  assert.deepEqual(first.calls, ["ok", "bad", "big", "net", "off"]);
  assert.deepEqual([first.unread, first.unreadable], [4, 4]);
  const saved = (await loadSessionMemory(o.dir, ENV)).threads;
  assert.deepEqual([saved["bad"]!.failedChangedAt, saved["big"]!.failedChangedAt], [AT, AT]);
  assert.equal(typeof saved["bad"]!.failedAt, "number");
  assert.deepEqual([saved["net"]!.failedAt, saved["off"]!.failedAt], [undefined, undefined], "a connection failure is not dated");
  // The next run: only the two the connection failed for. The others stay unread and are said unreadable.
  const second = await run(f, list, o);
  assert.deepEqual(second.calls, ["net", "off"]);
  assert.deepEqual([second.read, second.unread, second.unreadable], [2, 4, 4]);
  assert.deepEqual(second.deleted, new Set(), "a thread not asked for is still unread");
  // Memory only: nothing asked, and those not asked for on purpose are still counted as unreadable.
  const look = await run(f, list, { ...o, limit: 0, save: false });
  assert.deepEqual([look.read, look.unread, look.unreadable], [0, 4, 2]);
  // They use none of the limit.
  const limited = await run(f, [...list, thr("new")], { ...o, limit: 1 });
  assert.deepEqual(limited.calls, ["new"]);
  assert.deepEqual([limited.unread, limited.unreadable], [4, 2]);
  // The thread changed: asked again at once, and the new failure is the one remembered.
  const changed = await run(f, [thr("ok"), thr("bad", { changedAt: LATER }), thr("big")], o);
  assert.deepEqual(changed.calls, ["bad"]);
  assert.equal((await loadSessionMemory(o.dir, ENV)).threads["bad"]!.failedChangedAt, LATER);
  // A day after the failures: both are asked again, and fail again for another day.
  clock += FAILED_BACKOFF_MS;
  const nextDay = await run(f, [thr("ok"), thr("bad", { changedAt: LATER }), thr("big")], o);
  assert.deepEqual(nextDay.calls, ["bad", "big"]);
  assert.deepEqual((await run(f, [thr("ok"), thr("bad", { changedAt: LATER }), thr("big")], o)).calls, []);
  // A read that answers ends it.
  clock += FAILED_BACKOFF_MS;
  f.details.set("big", ["B"]);
  const healed = await run(f, [thr("ok"), thr("big")], o);
  assert.deepEqual(healed.calls, ["big"]);
  assert.deepEqual([healed.unread, healed.unreadable], [0, 0]);
  const entry = (await loadSessionMemory(o.dir, ENV)).threads["big"]!;
  assert.deepEqual([entry.failed, entry.failedAt, entry.failedChangedAt, entry.sessions], [undefined, undefined, undefined, ["B"]]);
});

test("90 details that stopped decoding are requested once, not on every cycle", async () => {
  const f = fakeT3();
  const o = opts({ limit: UNATTENDED_DETAIL_LIMIT });
  const threads = many(90);
  for (const t of threads) f.details.set(t.id, "shape");
  const requested: number[] = [];
  for (let cycle = 1; cycle <= 3; cycle++) {
    const r = await run(f, threads, o);
    requested.push(r.calls.length);
    assert.deepEqual([r.unread, r.unreadable], [90, 90], `cycle ${cycle}`);
  }
  assert.deepEqual(requested, [90, 0, 0]);
});

test("a failure the back-off holds keeps the ids seen before and never outranks a later good read", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", ["A"]);
  await run(f, [thr("t1")], o);
  const readAt = (await loadSessionMemory(o.dir, ENV)).threads["t1"]!.readAt;
  f.details.set("t1", "shape");
  const failed = await run(f, [thr("t1", { changedAt: LATER })], o);
  assert.deepEqual(idsOf(failed.threads, "t1"), ["A"]);
  const entry = (await loadSessionMemory(o.dir, ENV)).threads["t1"]!;
  assert.deepEqual([entry.readAt, entry.sessions, entry.failed, entry.failedChangedAt], [readAt, ["A"], true, LATER]);
  // Another process read it well since: its entry is the later read, whatever this run's failure says.
  await saveSessionMemory(o.dir, { environmentId: ENV, threads: { t1: { changedAt: LATER, readAt: readAt + 500, sessions: ["B"] } } });
  await saveSessionMemory(o.dir, { environmentId: ENV, threads: { t1: entry } });
  const merged = (await loadSessionMemory(o.dir, ENV)).threads["t1"]!;
  assert.deepEqual([merged.changedAt, merged.failed, merged.failedAt, [...merged.sessions].sort()], [LATER, undefined, undefined, ["A", "B"]]);
});

for (const why of ["unreachable", "shape"] as const) {
  test(`a first read that fails (${why}) never outranks a good read another process saved meanwhile`, async () => {
    const o = opts();
    const api = {
      environmentId: ENV,
      // Another process reads t1 well and saves it while this run's request for it is on its way, then this one fails.
      threadSessions: async (): Promise<ThreadSessionsRead> => {
        await saveSessionMemory(o.dir, { environmentId: ENV, threads: { t1: { changedAt: AT, readAt: o.now(), sessions: ["A"] } } });
        return { ok: false, why };
      },
    };
    const r = await heldThreads(api, [thr("t1")], { ...o, listedAt: o.now() });
    assert.equal(r.unreadable, 1, "this run could not read it");
    const entry = (await loadSessionMemory(o.dir, ENV)).threads["t1"]!;
    assert.deepEqual([entry.changedAt, entry.failed, entry.failedAt, entry.sessions], [AT, undefined, undefined, ["A"]], "the good read stays");
    // So the next run does not read it again, and nothing holds it back.
    const f = fakeT3();
    assert.deepEqual((await run(f, [thr("t1")], o)).calls, []);
  });
}

test("a list without a change time holds no read back", async () => {
  const f = fakeT3();
  const o = opts();
  f.details.set("t1", "shape");
  const bare = [thr("t1", { changedAt: undefined })];
  assert.deepEqual((await run(f, bare, o)).calls, ["t1"]);
  assert.deepEqual((await run(f, bare, o)).calls, ["t1"]);
});

test("a save that fails does not stop the run", async () => {
  const f = fakeT3();
  const o = opts();
  writeFileSync(o.dir, "a file where the state folder should be");
  f.details.set("t0", ["A"]);
  const r = await run(f, many(101), o);
  assert.equal(r.read, 101);
  assert.equal(r.unread, 0);
  assert.deepEqual(idsOf(r.threads, "t0"), ["A"]);
});

test("save: false writes nothing", async () => {
  const f = fakeT3();
  const o = opts({ save: false });
  f.details.set("t1", ["A"]);
  const r = await run(f, [...many(120), thr("t1x", { hasProviderThread: false })], o);
  assert.equal(r.read, 120);
  assert.equal(existsSync(o.dir), false, "not even the state or lock folder");
});

test("a run with nothing new writes nothing", async () => {
  const f = fakeT3();
  const o = opts();
  const threads = [thr("t1"), thr("t2", { hasProviderThread: false })];
  await run(f, threads, o);
  const file = join(o.dir, SESSIONS_FILE);
  const before = readFileSync(file, "utf8");
  writeFileSync(file, `${before}\n`);
  await run(f, threads, o);
  assert.equal(readFileSync(file, "utf8"), `${before}\n`);
});

test("without an environmentId nothing is read, deleted or saved", async () => {
  const f = fakeT3({ environmentId: null });
  const o = opts();
  const threads = [thr("t1"), thr("t2", { hasProviderThread: false }), thr("t3", { instanceId: "codex" })];
  const r = await run(f, threads, o);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.threads, threads);
  assert.deepEqual(r.deleted, new Set());
  assert.deepEqual({ unread: r.unread, unreadable: r.unreadable, reset: r.reset, read: r.read }, { unread: 1, unreadable: 1, reset: 0, read: 0 }, "nothing will read it: said unreadable, not still to read");
  assert.equal(existsSync(o.dir), false);
  const bare = await heldThreads({ threadSessions: f.api.threadSessions } as never, threads, { ...o, listedAt: o.now() });
  assert.equal(bare.read, 0);
});

test("the input threads are left unchanged", async () => {
  const f = fakeT3();
  f.details.set("t1", ["A"]);
  const threads = [thr("t1", { instanceHistory: ["claudeAgent"] }), thr("t2")];
  const copy = structuredClone(threads);
  const r = await run(f, threads, opts());
  assert.deepEqual(threads, copy);
  assert.notEqual(r.threads, threads);
  assert.notEqual(r.threads[0], threads[0]);
  assert.deepEqual(r.threads[0], { ...copy[0]!, sessionIds: ["A"] });
  assert.equal(r.threads[1], threads[1], "a thread with nothing remembered is the one given");
});

// Four at a time (part 4 of 0.8.0): the details are requested through the ordered window and committed in batch order,
// so the memory, the counts and what a killed process leaves equal a run one at a time. Every request stays open until
// the test answers it; one answer per event-loop turn, never a timer.

type Outcome = string[] | Exclude<ThreadSessionsRead, { ok: true }>["why"] | Error;

/** A T3 Code whose detail requests stay open until `answer`; an Error outcome rejects (the contract says it never does). */
function gatedT3(outcomes: ReadonlyMap<string, Outcome> = new Map()) {
  const open = new Map<string, () => void>(); // in start order
  const started: string[] = [];
  const answered: string[] = [];
  let maxOpen = 0;
  const api: Pick<T3Api, "environmentId" | "threadSessions"> = {
    environmentId: ENV,
    threadSessions: (id: string) => new Promise<ThreadSessionsRead>((resolve, reject) => {
      started.push(id);
      open.set(id, () => {
        const d = outcomes.get(id) ?? [];
        if (d instanceof Error) reject(d);
        else resolve(typeof d === "string" ? { ok: false, why: d } : { ok: true, sessionIds: [...d] });
      });
      maxOpen = Math.max(maxOpen, open.size);
    }),
  };
  return {
    api, started, answered,
    open: (): string[] => [...open.keys()],
    maxOpen: (): number => maxOpen,
    answer(id: string): void {
      const go = open.get(id);
      assert.ok(go, `${id} is not open`);
      open.delete(id);
      answered.push(id);
      go();
    },
  };
}
type Gated = ReturnType<typeof gatedT3>;
type Pick1 = (open: string[]) => string | undefined;

const firstOpen: Pick1 = (open) => open[0];

/** A different open request each turn, from a seeded generator: completion order shuffled, the same on every run. */
function shuffled(seed: number): Pick1 {
  let s = seed;
  return (open) => {
    if (open.length === 0) return undefined;
    s = (s * 1103515245 + 12345) % 2147483648;
    return open[s % open.length];
  };
}

/** Answers the open request `pick` names, one per event-loop turn, until `p` settles. */
async function drive<T>(g: Gated, p: Promise<T>, pick: Pick1 = firstOpen): Promise<T> {
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  for (let turn = 0; !settled; turn++) {
    if (turn > 1_000_000) throw new Error(`stuck with ${g.open().join(", ") || "nothing"} open`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const id = pick(g.open());
    if (id !== undefined) g.answer(id);
  }
  return p;
}

const fileOf = (dir: string): string | null => (existsSync(join(dir, SESSIONS_FILE)) ? readFileSync(join(dir, SESSIONS_FILE), "utf8") : null);
/** The thread ids the file holds, read synchronously (a check inside a progress call or a pick). */
const savedIds = (dir: string): string[] => {
  const text = fileOf(dir);
  return text === null ? [] : Object.keys((JSON.parse(text) as { threads: Record<string, unknown> }).threads).sort();
};

/** One call through the gated T3 Code, on its own state folder and clock (`prepare` may seed the memory first). */
async function gatedRun(threads: T3Thread[], outcomes: ReadonlyMap<string, Outcome>, extra: Partial<Opts>, pick: Pick1 = firstOpen, prepare?: (dir: string) => Promise<void>) {
  const o = opts(extra);
  if (prepare) await prepare(o.dir);
  const g = gatedT3(outcomes);
  const progress: number[] = [];
  const totals = new Set<number>();
  const held = await drive(g, heldThreads(g.api, threads, { ...o, listedAt: o.now(), onProgress: (done, total) => { progress.push(done); totals.add(total); } }), pick);
  return { held, g, o, progress, totals: [...totals], file: fileOf(o.dir) };
}

test("12 threads 4 at a time, the 7th answering last and the 3rd failing: the memory equals a run one at a time", async () => {
  const threads = many(12);
  const outcomes = new Map<string, Outcome>(threads.map((t) => [t.id, [`s-${t.id}`]]));
  outcomes.set("t2", "http");
  const one = await gatedRun(threads, outcomes, { concurrency: 1 });
  const four = await gatedRun(threads, outcomes, {}, (open) => open.find((id) => id !== "t6") ?? open[0]);
  assert.equal(one.g.maxOpen(), 1);
  assert.equal(four.g.maxOpen(), 4, "never more than 4 requests open, and 4 when there are enough");
  assert.deepEqual(four.g.started, threads.map((t) => t.id), "requested in batch order");
  assert.ok(four.g.answered.indexOf("t6") > four.g.answered.indexOf("t9"), `answered ${four.g.answered.join(",")}`);
  assert.deepEqual(four.progress, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(four.totals, [12]);
  assert.ok(four.file !== null);
  assert.equal(four.file, one.file, "t3-sessions.json byte for byte");
  assert.deepEqual(four.held, one.held);
  assert.deepEqual([four.held.read, four.held.unread, four.held.unreadable], [12, 1, 1]);
});

test("4 at a time, the save after 10 reads lands while requests 11 and 12 are open", async () => {
  const threads = many(12);
  const o = opts();
  const g = gatedT3();
  let openAtSave: string[] | undefined;
  // Requests 11 and 12 are answered only once the file exists: the save after the 10th commit must not wait for them.
  const pick: Pick1 = (open) => {
    if (openAtSave === undefined && fileOf(o.dir) !== null) openAtSave = open;
    return open.find((id) => (id !== "t10" && id !== "t11") || openAtSave !== undefined);
  };
  let atEleven: string[] = [];
  await drive(g, heldThreads(g.api, threads, { ...o, listedAt: o.now(), onProgress: (done) => { if (done === 11) atEleven = savedIds(o.dir); } }), pick);
  assert.deepEqual(openAtSave, ["t10", "t11"]);
  assert.deepEqual(atEleven, threads.slice(0, 10).map((t) => t.id).sort(), "exactly the first 10 reads");
  assert.deepEqual(savedIds(o.dir), threads.map((t) => t.id).sort());
});

test("4 at a time, 8 unreachable in a row: the window stops after the 5th, the 3 already sent are committed, the 9th is never asked", async () => {
  const f = fakeT3();
  const all = many(12);
  for (const t of all.slice(0, 8)) f.details.set(t.id, "unreachable");
  const o = opts();
  const r = await run(f, all, o);
  assert.deepEqual(r.calls, all.slice(0, 8).map((t) => t.id));
  assert.equal(r.read, 8);
  assert.equal(r.read, r.calls.length, "read counts every request made: a cycle's cap depends on it");
  assert.deepEqual([r.unread, r.unreadable], [12, 8]);
  const saved = (await loadSessionMemory(o.dir, ENV)).threads;
  assert.deepEqual(Object.keys(saved), all.slice(0, 8).map((t) => t.id));
  for (const entry of Object.values(saved)) assert.deepEqual([entry.failed, entry.failedAt, entry.gone], [true, undefined, undefined]);
});

/** A memory read before the listing: a thread that changed since, one that keeps its ids, one the listing lacks. */
const remembered = async (dir: string): Promise<void> => {
  await saveSessionMemory(dir, {
    environmentId: ENV,
    threads: {
      t1: { changedAt: "2025-12-01T00:00:00.000Z", readAt: 1, sessions: ["old-1"] },
      t3: { changedAt: "2025-12-01T00:00:00.000Z", readAt: 1, sessions: ["old-3"] },
      t9: { changedAt: null, readAt: 1, sessions: ["old-9"], failed: true },
      vanished: { changedAt: AT, readAt: 1, sessions: ["s-vanished"] },
    },
  });
};

for (const [name, mixed] of [["mixed outcomes", true], ["every detail answering", false]] as const) {
  test(`${name} answered in any order, 4 at a time: memory, counts, deletions and the next run equal a run one at a time`, async () => {
    const threads = many(20);
    const outcomes = new Map<string, Outcome>(threads.map((t) => [t.id, [`s-${t.id}`]]));
    if (mixed) {
      const why: Array<[string, Outcome]> = [
        ["t1", "shape"], ["t2", "too-large"], ["t3", "http"], ["t4", "unreachable"], ["t5", "gone"],
        ["t7", "unreachable"], ["t8", "unreachable"], ["t9", "unreachable"], ["t10", "unreachable"], ["t12", "shape"], ["t15", "too-large"],
      ];
      for (const [id, d] of why) outcomes.set(id, d);
    }
    const one = await gatedRun(threads, outcomes, { concurrency: 1 }, firstOpen, remembered);
    const nextOne = await gatedRun(threads, outcomes, { concurrency: 1, dir: one.o.dir, now: one.o.now });
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const four = await gatedRun(threads, outcomes, {}, shuffled(seed), remembered);
      assert.equal(four.g.maxOpen(), 4);
      assert.equal(four.file, one.file, `seed ${seed}: t3-sessions.json byte for byte`);
      assert.deepEqual(four.held, one.held, `seed ${seed}`);
      assert.deepEqual([four.progress, four.totals], [one.progress, one.totals]);
      // The back-off, the failed marks and the gone mark carry into the next run the same way.
      const next = await gatedRun(threads, outcomes, { dir: four.o.dir, now: four.o.now }, shuffled(seed + 100));
      assert.deepEqual(next.g.started, nextOne.g.started, `seed ${seed}: the next run's requests`);
      assert.equal(next.file, nextOne.file, `seed ${seed}: the next run's file`);
      assert.deepEqual(next.held, nextOne.held);
    }
    const saved = (await loadSessionMemory(one.o.dir, ENV)).threads;
    assert.equal(saved["vanished"]?.gone, true);
    if (mixed) {
      assert.deepEqual([typeof saved["t1"]?.failedAt, typeof saved["t2"]?.failedAt, saved["t3"]?.failedAt], ["number", "number", undefined]);
      // Dated with the change time the list showed when the detail failed (here AT), which the back-off compares.
      const listedChange = (id: string) => threads.find((t) => t.id === id)!.changedAt;
      assert.deepEqual([saved["t1"]?.failedChangedAt, saved["t2"]?.failedChangedAt], [listedChange("t1"), listedChange("t2")]);
      assert.deepEqual([listedChange("t1"), listedChange("t2")], [AT, AT]);
      assert.deepEqual(saved["t1"]?.sessions, ["old-1"], "a failed re-read keeps the ids seen before");
      assert.deepEqual(one.held.deleted, new Set(), "unread threads prove nothing");
      // Gone since the list: nothing remembered, asked again first; the dated failures (t1, t2, t12, t15) wait a day.
      assert.deepEqual(nextOne.g.started, ["t5", "t3", "t4", "t7", "t8", "t9", "t10"]);
    } else {
      assert.deepEqual(one.held.deleted, new Set(["s-vanished"]));
    }
  });
}

test("what a kill leaves: the file as request k starts 4 at a time is the file as request k-3 starts one at a time", async () => {
  const threads = many(30);
  const snapshots = async (extra: Partial<Opts>, pick: Pick1): Promise<Array<string | null>> => {
    const o = opts(extra);
    const g = gatedT3();
    const at: Array<string | null> = [];
    const api = { environmentId: ENV, threadSessions: (id: string) => { at.push(fileOf(o.dir)); return g.api.threadSessions(id); } };
    await drive(g, heldThreads(api, threads, { ...o, listedAt: o.now() }), pick);
    return at;
  };
  const one = await snapshots({ concurrency: 1 }, firstOpen);
  assert.equal(one.length, 30);
  assert.ok(one[29] !== null, "saved during the run");
  for (const seed of [1, 2, 3]) {
    const four = await snapshots({}, shuffled(seed));
    assert.equal(four.length, 30);
    for (let k = 0; k < 30; k++) assert.equal(four[k], one[Math.max(0, k - 3)], `seed ${seed}, request ${k + 1}`);
  }
});

for (const k of [1, 4, 11, 27]) {
  test(`a request that rejects at ${k}, 4 at a time: its error, the requests behind it settled, the memory a run one at a time leaves`, async () => {
    const threads = many(30);
    const boom = new Error(`request ${k} went wrong`);
    const outcomes = new Map<string, Outcome>([[`t${k - 1}`, boom]]);
    const attempt = async (extra: Partial<Opts>, pick: Pick1) => {
      const o = opts(extra);
      const g = gatedT3(outcomes);
      await assert.rejects(drive(g, heldThreads(g.api, threads, { ...o, listedAt: o.now() }), pick), (e) => e === boom);
      return { g, file: fileOf(o.dir) };
    };
    const one = await attempt({ concurrency: 1 }, firstOpen);
    for (const seed of [11, 12, 13]) {
      const four = await attempt({}, shuffled(seed));
      assert.equal(four.file, one.file, `seed ${seed}`);
      assert.equal(four.g.started.length, Math.min(30, k + 3), "the 3 behind it were sent, never committed");
      assert.deepEqual(four.g.open(), [], "every request settled before the call returned");
    }
  });
}

test("asked to stop before the reading: nothing is requested, nothing is proven deleted", async () => {
  const f = fakeT3();
  const o = opts();
  await remembered(o.dir);
  const r = await run(f, many(12), { ...o, stopped: () => true });
  assert.deepEqual(r.calls, []);
  assert.deepEqual([r.read, r.unread], [0, 12]);
  assert.deepEqual(r.deleted, new Set(), "a stopped reading proves nothing");
  assert.deepEqual(idsOf(r.threads, "t1"), ["old-1"], "the remembered ids are still attached");
});

test("asked to stop at the 2nd commit, 4 at a time: nothing more starts, the requests open are committed and saved", async () => {
  const threads = many(12);
  const g = gatedT3();
  const o = opts();
  let stop = false;
  const r = await drive(g, heldThreads(g.api, threads, { ...o, listedAt: o.now(), stopped: () => stop, onProgress: (done) => { if (done === 2) stop = true; } }));
  assert.deepEqual(g.started, ["t0", "t1", "t2", "t3", "t4"], "the one the window refilled before the stop, then nothing");
  assert.deepEqual(g.open(), []);
  assert.deepEqual([r.read, r.unread], [5, 7], "read counts every request made");
  assert.deepEqual(r.deleted, new Set());
  assert.deepEqual(savedIds(o.dir), ["t0", "t1", "t2", "t3", "t4"]);
});

for (const how of ["a request that rejects", "a progress line that throws"] as const) {
  test(`${how} 4 at a time: what was read is saved before the requests still open settle`, async () => {
    const threads = many(9);
    const boom = new Error("went wrong at the 3rd");
    const g = gatedT3(how === "a request that rejects" ? new Map<string, Outcome>([["t2", boom]]) : new Map());
    const o = opts();
    const onProgress = how === "a progress line that throws" ? (done: number): void => { if (done === 3) throw boom; } : undefined;
    // The requests behind the 3rd are answered only once the file exists: a save that waited for them would never come
    // (drive then gives up as stuck).
    const pick: Pick1 = (open) => open.find((id) => ["t0", "t1", "t2"].includes(id)) ?? (fileOf(o.dir) !== null ? open[0] : undefined);
    await assert.rejects(drive(g, heldThreads(g.api, threads, { ...o, onProgress, listedAt: o.now() }), pick), (e) => e === boom);
    assert.deepEqual(savedIds(o.dir), how === "a request that rejects" ? ["t0", "t1"] : ["t0", "t1", "t2"]);
    assert.deepEqual(g.open(), [], "every request settled before the call returned");
  });
}

test("a progress line that throws 4 at a time: the error goes on, the reads committed are saved, every request settles", async () => {
  const unhandled: unknown[] = [];
  const listener = (e: unknown): void => void unhandled.push(e);
  process.on("unhandledRejection", listener);
  try {
    const g = gatedT3();
    const o = opts();
    const boom = new Error("the terminal went away");
    const onProgress = (done: number): void => { if (done === 3) throw boom; };
    await assert.rejects(drive(g, heldThreads(g.api, many(9), { ...o, onProgress, listedAt: o.now() }), shuffled(5)), (e) => e === boom);
    assert.deepEqual(g.started, ["t0", "t1", "t2", "t3", "t4", "t5"], "nothing started after the throw");
    assert.deepEqual(g.open(), []);
    assert.deepEqual(savedIds(o.dir), ["t0", "t1", "t2"]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

for (const n of [130, 150]) {
  test(`limit 100 over ${n} threads, 4 at a time: exactly 100 requests start`, async () => {
    const r = await gatedRun(many(n), new Map(), { limit: UNATTENDED_DETAIL_LIMIT }, shuffled(n));
    assert.equal(r.g.started.length, 100);
    assert.equal(r.g.maxOpen(), 4);
    assert.deepEqual([r.held.read, r.held.unread], [100, n - 100]);
  });
}
