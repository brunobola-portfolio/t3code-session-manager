import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock } from "../../src/core/lock.ts";
import {
  SESSIONS_FILE, loadSessionMemory, resetEntries, saveSessionMemory, sessionsOfGoneThreads,
  type SessionMemory, type ThreadMemory,
} from "../../src/core/t3Sessions.ts";

const ENV = "env-1";
const EMPTY: SessionMemory = { environmentId: ENV, threads: {} };

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "t3sm-sessions-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const entry = (sessions: string[], readAt = 1000, changedAt: string | null = "2026-01-01T00:00:00.000Z"): ThreadMemory => ({ changedAt, readAt, sessions });
const memory = (threads: Record<string, ThreadMemory>, environmentId = ENV): SessionMemory => ({ environmentId, threads });
const fileText = (dir: string): Promise<string> => readFile(join(dir, SESSIONS_FILE), "utf8");
const sorted = (xs: readonly string[] | undefined): string[] => [...(xs ?? [])].sort();

/** `n` remembered threads t0..t(n-1), each naming its own session s0..s(n-1). */
const many = (n: number): SessionMemory => memory(Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, entry([`s${i}`])])));
/** A listing of those `n` that no longer has the first `missing` of them. */
const without = (n: number, missing: number): Set<string> => new Set(Array.from({ length: n - missing }, (_, i) => `t${i + missing}`));

test("save then load keeps ids and changedAt", () => withDir(async (dir) => {
  const saved = memory({
    t1: entry(["A", "B"], 5, "2026-02-03T04:05:06.000Z"),
    t2: entry([], 6, null),
    t3: { changedAt: null, readAt: 7, sessions: [], failed: true },
    t4: { changedAt: null, readAt: 8, sessions: ["C"], failed: true, failedAt: 9, failedChangedAt: "2026-02-04T00:00:00.000Z", gone: true },
    t5: { changedAt: "2026-02-03T04:05:06.000Z", readAt: 8, sessions: ["D"], gone: true },
    t6: { changedAt: "2026-02-03T04:05:06.000Z", readAt: 8, sessions: ["E"], gone: true, goneAt: 10 },
  });
  assert.equal(await saveSessionMemory(dir, saved), true);
  assert.deepEqual(await loadSessionMemory(dir, ENV), saved);
}));

test("the file holds the version, the environment, ids and times only", () => withDir(async (dir) => {
  const extra = { changedAt: null, readAt: 1, sessions: ["A", "A"], title: "never written" } as ThreadMemory;
  await saveSessionMemory(dir, memory({ t1: extra }));
  assert.deepEqual(JSON.parse(await fileText(dir)), { version: 1, environmentId: ENV, threads: { t1: { changedAt: null, readAt: 1, sessions: ["A"] } } });
  assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith(".tmp")), []);
}));

test("a missing file or folder loads empty", () => withDir(async (dir) => {
  assert.deepEqual(await loadSessionMemory(dir, ENV), EMPTY);
  assert.deepEqual(await loadSessionMemory(join(dir, "not-there"), ENV), EMPTY);
}));

test("a corrupt, truncated or wrong-version file loads empty, and the next save replaces it", () => withDir(async (dir) => {
  await saveSessionMemory(dir, memory({ t1: entry(["A"]) }));
  const good = await fileText(dir);
  const threads = { t1: entry(["A"]) };
  const bad = [
    good.slice(0, Math.floor(good.length / 2)),
    "",
    "not json",
    "null",
    "[]",
    JSON.stringify({ environmentId: ENV, threads }),
    JSON.stringify({ version: 2, environmentId: ENV, threads }),
    JSON.stringify({ version: 1, threads }),
    JSON.stringify({ version: 1, environmentId: ENV }),
    JSON.stringify({ version: 1, environmentId: ENV, threads: [entry(["A"])] }),
  ];
  for (const text of bad) {
    await writeFile(join(dir, SESSIONS_FILE), text);
    const loaded = await loadSessionMemory(dir, ENV);
    assert.deepEqual(loaded, EMPTY, text);
    assert.deepEqual(sessionsOfGoneThreads(loaded, new Set()), new Set(), text);
    assert.equal(await saveSessionMemory(dir, memory({ t2: entry(["B"]) })), true);
    assert.deepEqual(await loadSessionMemory(dir, ENV), memory({ t2: entry(["B"]) }), text);
  }
}));

test("a hand-edited entry of a wrong shape is dropped, the others are kept", () => withDir(async (dir) => {
  const bad: Record<string, unknown> = {
    notObject: "A",
    nullEntry: null,
    list: ["A"],
    noChangedAt: { readAt: 1, sessions: ["x"] },
    numberChangedAt: { changedAt: 5, readAt: 1, sessions: ["x"] },
    noReadAt: { changedAt: null, sessions: ["x"] },
    textReadAt: { changedAt: null, readAt: "1", sessions: ["x"] },
    noSessions: { changedAt: null, readAt: 1 },
    textSessions: { changedAt: null, readAt: 1, sessions: "x" },
    numberSession: { changedAt: null, readAt: 1, sessions: ["x", 2] },
    emptySession: { changedAt: null, readAt: 1, sessions: [""] },
    oddFailed: { changedAt: null, readAt: 1, sessions: ["x"], failed: "yes" },
    oddGone: { changedAt: null, readAt: 1, sessions: ["x"], gone: false },
    textGone: { changedAt: null, readAt: 1, sessions: ["x"], gone: "yes" },
    failedAtAlone: { changedAt: null, readAt: 1, sessions: ["x"], failed: true, failedAt: 5 },
    failedChangedAtAlone: { changedAt: null, readAt: 1, sessions: ["x"], failed: true, failedChangedAt: "c" },
    failedAtNotFailed: { changedAt: null, readAt: 1, sessions: ["x"], failedAt: 5, failedChangedAt: "c" },
    textFailedAt: { changedAt: null, readAt: 1, sessions: ["x"], failed: true, failedAt: "5", failedChangedAt: "c" },
    nullFailedAt: { changedAt: null, readAt: 1, sessions: ["x"], failed: true, failedAt: null, failedChangedAt: "c" },
    numberFailedChangedAt: { changedAt: null, readAt: 1, sessions: ["x"], failed: true, failedAt: 5, failedChangedAt: 6 },
    goneAtNotGone: { changedAt: null, readAt: 1, sessions: ["x"], goneAt: 5 },
    textGoneAt: { changedAt: null, readAt: 1, sessions: ["x"], gone: true, goneAt: "5" },
    nullGoneAt: { changedAt: null, readAt: 1, sessions: ["x"], gone: true, goneAt: null },
  };
  const text = JSON.stringify({ version: 1, environmentId: ENV, threads: { ...bad, good: { ...entry(["A"]), extra: 1 } } })
    .replace('"threads":{', '"threads":{"__proto__":{"changedAt":null,"readAt":1,"sessions":["P"]},');
  await writeFile(join(dir, SESSIONS_FILE), text);
  const loaded = await loadSessionMemory(dir, ENV);
  assert.deepEqual(Object.keys(loaded.threads).sort(), ["__proto__", "good"]);
  assert.deepEqual(loaded.threads["good"], entry(["A"]));
  assert.equal(Object.getPrototypeOf(loaded.threads), Object.prototype);
}));

test("another environmentId loads empty; saving writes the new environment only", () => withDir(async (dir) => {
  await saveSessionMemory(dir, memory({ t1: entry(["A"]) }));
  assert.deepEqual(await loadSessionMemory(dir, "env-2"), memory({}, "env-2"));
  assert.equal(await saveSessionMemory(dir, memory({ t2: entry(["B"]) }, "env-2")), true);
  assert.deepEqual(await loadSessionMemory(dir, "env-2"), memory({ t2: entry(["B"]) }, "env-2"));
  assert.deepEqual(await loadSessionMemory(dir, ENV), EMPTY);
  assert.ok(!(await fileText(dir)).includes('"t1"'));
}));

test("save unites ids with what another process saved meanwhile", () => withDir(async (dir) => {
  await saveSessionMemory(dir, memory({ t1: entry(["A"], 2000, "newer"), t3: entry(["D"], 1000, "older") }));
  const older = memory({ t1: entry(["B"], 1000, "older"), t2: entry(["C"], 1000, "older"), t3: { changedAt: null, readAt: 2000, sessions: [], failed: true } });
  const before = structuredClone(older);
  assert.equal(await saveSessionMemory(dir, older), true);
  const loaded = await loadSessionMemory(dir, ENV);
  assert.deepEqual(sorted(loaded.threads["t1"]?.sessions), ["A", "B"]);
  assert.deepEqual([loaded.threads["t1"]?.changedAt, loaded.threads["t1"]?.readAt], ["newer", 2000]);
  assert.deepEqual(loaded.threads["t2"], entry(["C"], 1000, "older"));
  // the later read wins the rest, its mark of a failed read included; the ids recorded before stay
  assert.deepEqual(loaded.threads["t3"], { changedAt: null, readAt: 2000, sessions: ["D"], failed: true });
  assert.deepEqual(older, before, "the caller's memory is not changed");
  // and a later good read clears the mark
  await saveSessionMemory(dir, memory({ t3: entry(["D"], 3000, "latest") }));
  assert.deepEqual((await loadSessionMemory(dir, ENV)).threads["t3"], entry(["D"], 3000, "latest"));
}));

test("of two saves of one thread the later read wins the gone mark and the failure's date; the saver's on a tie", () => withDir(async (dir) => {
  const at = "2026-01-01T00:00:00.000Z";
  const load = async () => (await loadSessionMemory(dir, ENV)).threads;
  await saveSessionMemory(dir, memory({ t1: entry(["A"], 1000), t2: { ...entry(["B"], 2000), gone: true }, t3: entry(["C"], 2000) }));
  // A tie (a mark changes no read time): the saver's listing decides, to set the mark and to clear it.
  await saveSessionMemory(dir, memory({ t1: { ...entry(["A"], 1000), gone: true } }));
  assert.equal((await load())["t1"]?.gone, true);
  await saveSessionMemory(dir, memory({ t1: entry(["A"], 1000) }));
  assert.equal((await load())["t1"]?.gone, undefined);
  // An older read loses: its mark does not replace what the later read saw, in either direction.
  await saveSessionMemory(dir, memory({ t2: entry(["B"], 1000), t3: { ...entry(["C"], 1000), gone: true } }));
  assert.deepEqual([(await load())["t2"]?.gone, (await load())["t3"]?.gone], [true, undefined]);
  // The same for a dated failure.
  const failed: ThreadMemory = { changedAt: null, readAt: 1000, sessions: [], failed: true, failedAt: 5000, failedChangedAt: at };
  await saveSessionMemory(dir, memory({ t1: failed }));
  assert.deepEqual((await load())["t1"], { ...failed, sessions: ["A"] });
  await saveSessionMemory(dir, memory({ t3: failed }));
  assert.deepEqual((await load())["t3"], entry(["C"], 2000), "a failure never outranks a later good read");
}));

test("a gone mark is cleared only by a save whose listing is at least as new as the one that set it", () => withDir(async (dir) => {
  const load = async () => (await loadSessionMemory(dir, ENV)).threads["t1"];
  const marked: ThreadMemory = { ...entry(["A"], 1000), gone: true, goneAt: 5000 };
  await saveSessionMemory(dir, memory({ t1: marked }));
  // An older listing, or a saver that names none, leaves the mark, also with a later read of its own.
  await saveSessionMemory(dir, memory({ t1: entry(["A"], 1000) }), new Set(), { listedAt: 4999 });
  assert.deepEqual(await load(), marked);
  await saveSessionMemory(dir, memory({ t1: entry(["A", "B"], 6000) }));
  assert.deepEqual(await load(), { ...entry(["A", "B"], 6000), gone: true, goneAt: 5000 });
  // A listing as new clears it.
  await saveSessionMemory(dir, memory({ t1: entry(["A"], 6000) }), new Set(), { listedAt: 5000 });
  assert.deepEqual(await load(), entry(["A", "B"], 6000));
  // Two marks: the newer listing's time stays.
  await saveSessionMemory(dir, memory({ t1: { ...entry([], 6000), gone: true, goneAt: 7000 } }));
  await saveSessionMemory(dir, memory({ t1: { ...entry([], 6000), gone: true, goneAt: 6500 } }), new Set(), { listedAt: 6500 });
  assert.equal((await load())?.goneAt, 7000);
}));

test("concurrent saves lose no ids: each one is written or says it was skipped", () => withDir(async (dir) => {
  const ids = Array.from({ length: 8 }, (_, i) => `S${i}`);
  const save = (i: number): Promise<boolean> => saveSessionMemory(dir, memory({ shared: entry([ids[i]!], i), [`t${i}`]: entry([ids[i]!], i) }));
  const written = new Set<number>();
  let pending = [...ids.keys()];
  // All at once; the skipped ones go again together. Every round starts with the lock free, so one at least writes.
  while (pending.length > 0) {
    const results = await Promise.all(pending.map(save));
    const done = pending.filter((_, n) => results[n]);
    assert.ok(done.length >= 1);
    for (const i of done) written.add(i);
    pending = pending.filter((i) => !written.has(i));
    const loaded = await loadSessionMemory(dir, ENV);
    assert.deepEqual(sorted(loaded.threads["shared"]?.sessions), [...written].map((i) => ids[i]!).sort());
    for (const [i, id] of ids.entries()) assert.deepEqual(loaded.threads[`t${i}`]?.sessions, written.has(i) ? [id] : undefined);
  }
  assert.equal(written.size, ids.length);
}));

test("a dropped entry is not resurrected by the merge", () => withDir(async (dir) => {
  await saveSessionMemory(dir, memory({ t1: entry(["A"]), t2: entry(["B"]) }));
  // dropped, whether the caller's memory still holds it or not
  assert.equal(await saveSessionMemory(dir, memory({ t1: entry(["A"]), t2: entry(["B"]) }), new Set(["t1"])), true);
  assert.deepEqual(Object.keys((await loadSessionMemory(dir, ENV)).threads), ["t2"]);
  await saveSessionMemory(dir, memory({ t3: entry(["C"]) }));
  assert.equal(await saveSessionMemory(dir, memory({}), new Set(["t2"])), true);
  // t3 is only absent from the caller's memory, not dropped: it stays
  assert.deepEqual((await loadSessionMemory(dir, ENV)).threads, { t3: entry(["C"]) });
}));

test("a held lock skips the save and returns false", () => withDir(async (dir) => {
  const lockDir = join(dir, "t3-sessions.lock.d");
  const held = await acquireLock(lockDir);
  assert.ok(held);
  try {
    assert.equal(await saveSessionMemory(dir, memory({ t1: entry(["A"]) })), false);
    await assert.rejects(fileText(dir), { code: "ENOENT" });
  } finally {
    await held.release();
  }
  assert.equal(await saveSessionMemory(dir, memory({ t1: entry(["A"]) })), true);
  // the save released its own lock
  const again = await acquireLock(lockDir);
  assert.ok(again);
  await again.release();
}));

test("a save that cannot re-read a file that is there writes nothing", () => withDir(async (dir) => {
  await saveSessionMemory(dir, memory({ t1: entry(["A"]) }));
  const before = await fileText(dir);
  const busy = async (): Promise<string> => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); };
  assert.equal(await saveSessionMemory(dir, memory({ t2: entry(["B"]) }), new Set(), { read: busy }), false);
  assert.equal(await fileText(dir), before);
  // no file at all is not a failure to read one, and the lock was released
  const missing = async (): Promise<string> => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  assert.equal(await saveSessionMemory(dir, memory({ t2: entry(["B"]) }), new Set(), { read: missing }), true);
  assert.deepEqual(await loadSessionMemory(dir, ENV), memory({ t2: entry(["B"]) }));
}));

test("a save that fails to write releases the lock", () => withDir(async (dir) => {
  const circular = { changedAt: null, readAt: 1n as unknown as number, sessions: ["A"] };
  await assert.rejects(saveSessionMemory(dir, memory({ t1: circular })), TypeError);
  assert.equal(await saveSessionMemory(dir, memory({ t1: entry(["A"]) })), true);
}));

test("reset needs both more than 20 and more than a quarter", () => {
  assert.deepEqual(resetEntries(many(100), without(100, 20)), new Set());
  assert.deepEqual(resetEntries(many(100), without(100, 25)), new Set());
  assert.deepEqual(resetEntries(many(100), without(100, 26)), new Set(Array.from({ length: 26 }, (_, i) => `t${i}`)));
  assert.deepEqual(resetEntries(many(200), without(200, 30)), new Set());
  assert.equal(resetEntries(many(21), without(21, 21)).size, 21);
  assert.equal(resetEntries(many(20), without(20, 20)).size, 0);
  assert.equal(resetEntries(EMPTY, new Set(["t1"])).size, 0);
  // listed threads the memory never saw change nothing
  assert.equal(resetEntries(many(100), new Set([...without(100, 26), "new-1", "new-2"])).size, 26);
});

test("a reset counts only the threads this listing is the first to miss, against those no listing missed", () => {
  const marked = (n: number, gone: number): SessionMemory => {
    const m = many(n);
    for (let i = 0; i < gone; i++) m.threads[`t${i}`] = { ...m.threads[`t${i}`]!, gone: true };
    return m;
  };
  // 21 missing in all, 18 of them known from earlier listings: 3 new ones are no reset.
  assert.deepEqual(resetEntries(marked(60, 18), without(60, 21)), new Set());
  // 21 new ones on top of 18 known: a reset of those 21 only (21 of the 42 unmarked).
  assert.deepEqual(resetEntries(marked(60, 18), without(60, 39)), new Set(Array.from({ length: 21 }, (_, i) => `t${i + 18}`)));
  // The share is taken of the unmarked entries: 21 of 84 is not more than a quarter, 21 of 83 is.
  assert.equal(resetEntries(marked(100, 16), without(100, 37)).size, 0);
  assert.equal(resetEntries(marked(100, 17), without(100, 38)).size, 21);
  // A marked thread that is listed again changes nothing.
  assert.equal(resetEntries(marked(60, 18), new Set(Object.keys(many(60).threads))).size, 0);
});

test("a thread marked gone still counts as gone", () => {
  const m = memory({ t1: { ...entry(["A", "B"]), gone: true }, t2: entry(["B"]) });
  assert.deepEqual(sessionsOfGoneThreads(m, new Set(["t2"])), new Set(["A"]));
  assert.deepEqual(sessionsOfGoneThreads(m, new Set()), new Set(["A", "B"]));
  // Listed again before the mark was cleared: the listing decides.
  assert.deepEqual(sessionsOfGoneThreads(m, new Set(["t1", "t2"])), new Set());
});

test("a session is of gone threads only when every thread naming it is gone", () => {
  const m = memory({ t1: entry(["A", "B"]), t2: entry(["B"]) });
  assert.deepEqual(sessionsOfGoneThreads(m, new Set(["t2"])), new Set(["A"]));
  assert.deepEqual(sessionsOfGoneThreads(m, new Set(["t1"])), new Set());
  assert.deepEqual(sessionsOfGoneThreads(m, new Set()), new Set(["A", "B"]));
  assert.deepEqual(sessionsOfGoneThreads(m, new Set(["t1", "t2"])), new Set());
  assert.deepEqual(sessionsOfGoneThreads(EMPTY, new Set()), new Set());
});
