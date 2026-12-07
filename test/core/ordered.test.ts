import { test } from "node:test";
import assert from "node:assert/strict";
import { errorCode, inOrder, isFileHandleLimit, MAX_CONCURRENCY, parseConcurrency, type InOrder, type Settled } from "../../src/core/ordered.ts";

// Every task here waits on a deferred the test settles by hand: no timers, no sleeps. `flush` only lets the event
// loop turn so the microtasks run; it never waits for time to pass.

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}
const flush = async (turns = 5): Promise<void> => { for (let i = 0; i < turns; i++) await new Promise<void>((r) => setImmediate(r)); };
const fileErr = (code: string): Error => Object.assign(new Error(`synthetic ${code}`), { code });

type S = Settled<string, string>;

interface Call { index: number; attempt: number; d: Deferred<string>; decided: boolean; aloneAtStart: boolean; error?: unknown }

/** A task the test drives. `outcome(index, attempt)` returns the error a call rejects with, or undefined to resolve `v<index>`. */
function controlled(events: string[], outcome: (index: number, attempt: number) => unknown = () => undefined) {
  const calls: Call[] = [];
  const attempts = new Map<number, number>();
  let running = 0;
  let maxRunning = 0;
  const task = (_item: string, index: number): Promise<string> => {
    const attempt = (attempts.get(index) ?? 0) + 1;
    attempts.set(index, attempt);
    events.push(attempt === 1 ? `start ${index}` : `retry ${index}`);
    const call: Call = { index, attempt, d: deferred<string>(), decided: false, aloneAtStart: running === 0 };
    calls.push(call);
    running++;
    maxRunning = Math.max(maxRunning, running);
    return call.d.promise.finally(() => { running--; });
  };
  const find = (index: number, attempt?: number): Call => {
    const found = calls.filter((c) => c.index === index && (attempt === undefined || c.attempt === attempt));
    const call = found[found.length - 1];
    assert.ok(call, `call ${index} started`);
    return call;
  };
  const settle = (call: Call): void => {
    assert.equal(call.decided, false, `call ${call.index}#${call.attempt} settled once`);
    call.decided = true;
    events.push(`settle ${call.index}`);
    const error = outcome(call.index, call.attempt);
    if (error === undefined) call.d.resolve(`v${call.index}`);
    else { call.error = error; call.d.reject(error); }
  };
  return {
    task,
    calls,
    find,
    settle,
    settleIndex: (index: number, attempt?: number) => settle(find(index, attempt)),
    pending: (): Call[] => calls.filter((c) => !c.decided),
    maxRunning: () => maxRunning,
  };
}
type Controlled = ReturnType<typeof controlled>;

/** A synchronous source that logs each pull and its own close. */
function* source(n: number, events: string[]): Generator<string> {
  try {
    for (let i = 0; i < n; i++) { events.push(`pull ${i}`); yield `item${i}`; }
  } finally { events.push("source closed"); }
}

async function consume(w: InOrder<string, string>, events: string[], out: S[], onCommit?: (s: S) => void): Promise<S[]> {
  for await (const s of w) { events.push(`commit ${s.index}`); out.push(s); onCommit?.(s); }
  return out;
}

/** Settles the started calls one at a time, in the order `choose` picks, until `done` settles. */
async function drive<X>(done: Promise<X>, t: Controlled, choose: (pending: Call[]) => Call = (p) => p[0]!): Promise<X> {
  let finished = false;
  done.then(() => { finished = true; }, () => { finished = true; });
  for (;;) {
    await flush();
    if (finished) return done;
    const pending = t.pending();
    if (pending.length === 0) throw new Error("stuck: nothing to settle and the window has not finished");
    t.settle(choose(pending));
  }
}

function lcg(seed: number): () => number {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
}

const only = (events: string[], re: RegExp): string[] => events.filter((e) => re.test(e));
const windowEvents = (events: string[]): string[] => only(events, /^(start|retry|commit) /);

/** Item j starts only after item j - limit committed, and started minus committed never exceeds limit. */
function assertWindow(events: string[], limit: number): void {
  const committed = new Set<number>();
  let started = 0;
  for (const e of events) {
    const [kind, n] = e.split(" ");
    const j = Number(n);
    if (kind === "commit") committed.add(j);
    if (kind === "start") {
      started++;
      if (j >= limit) assert.ok(committed.has(j - limit), `start ${j} only after commit ${j - limit}: ${events.join(", ")}`);
      assert.ok(started - committed.size <= limit, `at most ${limit} uncommitted at start ${j}`);
    }
  }
}

/** Every `pull i` is immediately followed by `start i`: the source is read lazily, one item per start. */
function assertLazy(events: string[]): void {
  events.forEach((e, k) => {
    if (e.startsWith("pull ")) assert.equal(events[k + 1], `start ${e.slice(5)}`, `pulled ${e.slice(5)} only to start it`);
  });
}

function watchUnhandled(): { list: unknown[]; done: () => Promise<void> } {
  const list: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { list.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  return {
    list,
    done: async () => {
      await flush(10);
      process.off("unhandledRejection", onUnhandled);
      assert.deepEqual(list, [], "no unhandled rejection");
    },
  };
}

const values = (out: S[]): Array<[number, string, boolean, unknown]> =>
  out.map((s) => [s.index, s.item, s.ok, s.ok ? s.value : s.error]);

/** What a plain sequential loop over the same outcomes produces. */
function sequential(n: number, outcome: (index: number, attempt: number) => unknown): Array<[number, string, boolean, unknown]> {
  const out: Array<[number, string, boolean, unknown]> = [];
  for (let i = 0; i < n; i++) {
    const error = outcome(i, 1);
    out.push(error === undefined ? [i, `item${i}`, true, `v${i}`] : [i, `item${i}`, false, error]);
  }
  return out;
}

test("tasks that finish in reverse order are still committed in input order", async () => {
  const events: string[] = [];
  const t = controlled(events);
  const out: S[] = [];
  const done = consume(inOrder(source(10, events), 4, t.task), events, out);
  await drive(done, t, (p) => p[p.length - 1]!);
  assert.deepEqual(values(out), sequential(10, () => undefined));
  assert.deepEqual(only(events, /^commit /), Array.from({ length: 10 }, (_, i) => `commit ${i}`));
  assertWindow(events, 4);
  assertLazy(events);
  assert.equal(t.maxRunning(), 4);
});

test("the window never holds more than the limit and item j starts only after item j - limit committed", async () => {
  const errors = new Map<number, Error>();
  const outcome = (index: number): unknown => {
    if (index % 5 !== 4) return undefined;
    if (!errors.has(index)) errors.set(index, new Error(`synthetic failure ${index}`));
    return errors.get(index);
  };
  const unhandled = watchUnhandled();
  for (const limit of [1, 2, 3, 4, 8]) {
    for (let seed = 1; seed <= 25; seed++) {
      const events: string[] = [];
      const t = controlled(events, outcome);
      const rnd = lcg(seed * 31 + limit);
      const out: S[] = [];
      await drive(consume(inOrder(source(12, events), limit, t.task), events, out), t, (p) => p[Math.floor(rnd() * p.length)]!);
      assert.deepEqual(values(out), sequential(12, outcome), `limit ${limit} seed ${seed}`);
      assertWindow(events, limit);
      assertLazy(events);
      assert.ok(t.maxRunning() <= limit, `limit ${limit} seed ${seed}: ${t.maxRunning()} running`);
      assert.equal(t.calls.length, 12, "each item runs once");
    }
  }
  await unhandled.done();
});

test("with limit 1 the events alternate start and commit, like a sequential loop", async () => {
  const events: string[] = [];
  const t = controlled(events);
  const out: S[] = [];
  await drive(consume(inOrder(source(6, events), 1, t.task), events, out), t);
  const expected: string[] = [];
  for (let i = 0; i < 6; i++) expected.push(`start ${i}`, `commit ${i}`);
  assert.deepEqual(windowEvents(events), expected);
  assert.deepEqual(values(out), sequential(6, () => undefined));
});

test("stop() at item 2 of 10 with limit 4 commits 0..5 and never starts or pulls 6..9", async () => {
  const events: string[] = [];
  const t = controlled(events);
  const out: S[] = [];
  const w = inOrder(source(10, events), 4, t.task);
  await drive(consume(w, events, out, (s) => { if (s.index === 2) w.stop(); }), t, (p) => p[p.length - 1]!);
  assert.deepEqual(out.map((s) => s.index), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(only(events, /^start /), [0, 1, 2, 3, 4, 5].map((i) => `start ${i}`));
  assert.deepEqual(only(events, /^pull /), [0, 1, 2, 3, 4, 5].map((i) => `pull ${i}`));
  assert.equal(events[events.length - 1], "source closed", "the source is closed once the started items committed");
});

test("stop() before the first pull starts nothing", async () => {
  const events: string[] = [];
  const t = controlled(events);
  const w = inOrder(source(3, events), 4, t.task);
  w.stop();
  assert.deepEqual(await drive(consume(w, events, []), t), []);
  assert.equal(t.calls.length, 0);
  assert.deepEqual(only(events, /^pull /), []);
});

test("leaving the loop early starts nothing more and settles every started task before return() resolves", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const t = controlled(events, (index) => (index === 3 ? new Error("synthetic 3") : index === 5 ? fileErr("EACCES") : undefined));
  const w = inOrder(source(10, events), 4, t.task);
  const it = w[Symbol.asyncIterator]();
  for (let i = 0; i < 3; i++) {
    const next = it.next();
    await flush();
    t.settleIndex(i);
    const r = await next;
    assert.ok(r.done !== true, `item ${i} handed over`);
    assert.equal(r.value.index, i);
  }
  // Item 2 was handed over but the consumer never came back: 0..5 started, 3..5 still running.
  assert.deepEqual(only(events, /^start /), [0, 1, 2, 3, 4, 5].map((i) => `start ${i}`));
  assert.ok(it.return);
  let returned = false;
  const r = it.return(undefined).then((v) => { returned = true; return v; });
  await flush();
  assert.equal(returned, false, "return() waits for the started tasks");
  t.settleIndex(3); // rejects
  await flush();
  assert.equal(returned, false);
  t.settleIndex(5); // rejects
  t.settleIndex(4);
  assert.deepEqual(await r, { done: true, value: undefined });
  assert.deepEqual(only(events, /^start /), [0, 1, 2, 3, 4, 5].map((i) => `start ${i}`), "no new start");
  assert.ok(events.indexOf("source closed") > events.lastIndexOf("settle 4"), "the source closes after the started tasks settled");
  assert.deepEqual(await it.next(), { done: true, value: undefined });
  await unhandled.done();
});

test("a for-await break at item 2 starts nothing more and settles the started tasks", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const t = controlled(events, (index) => (index === 4 ? new Error("synthetic 4") : undefined));
  const w = inOrder(source(10, events), 4, t.task);
  const consumer = (async () => { for await (const s of w) { events.push(`commit ${s.index}`); if (s.index === 2) break; } })();
  await drive(consumer, t);
  assert.deepEqual(only(events, /^start /), [0, 1, 2, 3, 4, 5].map((i) => `start ${i}`));
  assert.equal(t.pending().length, 0, "every started task settled");
  assert.equal(events[events.length - 1], "source closed");
  await unhandled.done();
});

test("a consumer that rethrows a rejected item at its commit starts nothing more and leaves no unhandled rejection", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const boom = new Error("synthetic 2");
  const t = controlled(events, (index) => (index === 2 ? boom : index === 4 ? new Error("synthetic 4") : undefined));
  const w = inOrder(source(10, events), 4, t.task);
  const consumer = (async () => { for await (const s of w) { events.push(`commit ${s.index}`); if (!s.ok) throw s.error; } })();
  await assert.rejects(drive(consumer, t), (e) => e === boom);
  assert.deepEqual(only(events, /^start /), [0, 1, 2, 3, 4, 5].map((i) => `start ${i}`));
  assert.equal(t.pending().length, 0, "every started task settled");
  await unhandled.done();
});

test("a task that throws synchronously counts as a rejection", async () => {
  const unhandled = watchUnhandled();
  const boom = new Error("synthetic sync throw");
  const task = (item: string, index: number): Promise<string> => {
    if (index === 1) throw boom;
    return Promise.resolve(`v${item}`);
  };
  const out: S[] = [];
  for await (const s of inOrder(["a", "b", "c"], 3, task)) out.push(s);
  assert.deepEqual(out, [
    { item: "a", index: 0, ok: true, value: "va" },
    { item: "b", index: 1, ok: false, error: boom },
    { item: "c", index: 2, ok: true, value: "vc" },
  ]);
  await unhandled.done();
});

test("EMFILE: the window drains, retries the item alone, commits the retry at its index and runs the rest one at a time", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const t = controlled(events, (index, attempt) => (index === 3 && attempt === 1 ? fileErr("EMFILE") : undefined));
  const out: S[] = [];
  const done = consume(inOrder(source(10, events), 4, t.task, { retryAlone: isFileHandleLimit }), events, out);
  await flush();
  for (const i of [0, 1, 2]) { t.settleIndex(i); await flush(); }
  assert.deepEqual(only(events, /^(start|commit) /).slice(-6), ["commit 0", "start 4", "commit 1", "start 5", "commit 2", "start 6"]);
  t.settleIndex(3); // EMFILE while 4..6 run
  await flush();
  const before = windowEvents(events).length;
  t.settleIndex(4);
  await flush();
  t.settleIndex(6);
  await flush();
  assert.equal(windowEvents(events).length, before, "nothing starts, and no retry, until every started task settled");
  t.settleIndex(5);
  await flush();
  assert.deepEqual(windowEvents(events).slice(before), ["retry 3"]);
  assert.equal(t.find(3, 2).aloneAtStart, true, "the retry runs alone");
  await drive(done, t);
  assert.deepEqual(windowEvents(events).slice(before), [
    "retry 3", "commit 3", "commit 4", "commit 5", "commit 6",
    "start 7", "commit 7", "start 8", "commit 8", "start 9", "commit 9",
  ]);
  for (const i of [7, 8, 9]) assert.equal(t.find(i).aloneAtStart, true, `item ${i} runs alone`);

  const seqEvents: string[] = [];
  const seq = controlled(seqEvents);
  const seqOut: S[] = [];
  await drive(consume(inOrder(source(10, seqEvents), 1, seq.task), seqEvents, seqOut), seq);
  assert.deepEqual(out, seqOut, "the output equals a limit-1 run");
  await unhandled.done();
});

test("EMFILE twice: the retry's failure is committed as ok: false", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const t = controlled(events, (index) => (index === 3 ? fileErr("EMFILE") : undefined));
  const out: S[] = [];
  await drive(consume(inOrder(source(8, events), 4, t.task, { retryAlone: isFileHandleLimit }), events, out), t);
  const third = out[3]!;
  assert.equal(third.ok, false);
  if (!third.ok) assert.equal(third.error, t.find(3, 2).error, "the second error is the one committed");
  assert.equal(t.calls.filter((c) => c.index === 3).length, 2, "retried once, not again");
  assert.deepEqual(out.map((s) => s.index), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(out.filter((s) => s.index !== 3).map((s) => s.ok), [true, true, true, true, true, true, true]);
  await unhandled.done();
});

test("EMFILE and ENFILE on several running items: each is retried alone and the output equals a limit-1 run", async () => {
  const unhandled = watchUnhandled();
  const failing = new Map([[3, "EMFILE"], [4, "ENFILE"], [6, "EMFILE"]]);
  const outcome = (index: number, attempt: number): unknown => (attempt === 1 && failing.has(index) ? fileErr(failing.get(index)!) : undefined);
  for (let seed = 1; seed <= 20; seed++) {
    const events: string[] = [];
    const t = controlled(events, outcome);
    const rnd = lcg(seed);
    const out: S[] = [];
    await drive(consume(inOrder(source(12, events), 4, t.task, { retryAlone: isFileHandleLimit }), events, out), t, (p) => p[Math.floor(rnd() * p.length)]!);
    assert.deepEqual(values(out), sequential(12, () => undefined), `seed ${seed}`);
    for (const c of t.calls.filter((x) => x.attempt === 2)) assert.equal(c.aloneAtStart, true, `seed ${seed}: retry ${c.index} alone`);
    for (const c of t.calls.filter((x) => x.index >= 7)) assert.equal(c.aloneAtStart, true, `seed ${seed}: ${c.index} alone`);
    assert.deepEqual(t.calls.filter((c) => c.attempt === 2).map((c) => c.index), [3, 4, 6]);
    assertWindow(events, 4);
  }
  await unhandled.done();
});

test("no retry without retryAlone, when it says no, with limit 1, or after stop()", async () => {
  const unhandled = watchUnhandled();
  const outcome = (index: number, attempt: number): unknown => (index === 3 && attempt === 1 ? fileErr("EMFILE") : undefined);
  const cases: Array<[string, number, { retryAlone?: (e: unknown) => boolean } | undefined, boolean]> = [
    ["no option", 4, undefined, false],
    ["predicate says no", 4, { retryAlone: () => false }, false],
    ["limit 1", 1, { retryAlone: isFileHandleLimit }, false],
    ["stopped", 4, { retryAlone: isFileHandleLimit }, true],
  ];
  for (const [name, limit, o, stop] of cases) {
    const events: string[] = [];
    const t = controlled(events, outcome);
    const out: S[] = [];
    const w = inOrder(source(10, events), limit, t.task, o);
    await drive(consume(w, events, out, (s) => { if (stop && s.index === 2) w.stop(); }), t);
    assert.equal(t.calls.filter((c) => c.index === 3).length, 1, `${name}: one call for item 3`);
    const third = out[3]!;
    assert.equal(third.ok, false, name);
    if (!third.ok) assert.equal(third.error, t.find(3).error, name);
    assert.equal(out.length, stop ? 6 : 10, name);
  }
  await unhandled.done();
});

test("stop() while an EMFILE item waits for the others to settle: no retry, the item committed ok: false, nothing more", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const t = controlled(events, (index, attempt) => (index === 3 && attempt === 1 ? fileErr("EMFILE") : undefined));
  const out: S[] = [];
  const w = inOrder(source(10, events), 4, t.task, { retryAlone: isFileHandleLimit });
  const done = consume(w, events, out);
  await flush();
  for (const i of [0, 1, 2]) { t.settleIndex(i); await flush(); }
  t.settleIndex(3); // EMFILE while 4..6 run: its commit now waits for them
  await flush();
  w.stop(); // from outside the loop, during that wait
  for (const i of [4, 5, 6]) { t.settleIndex(i); await flush(); }
  await drive(done, t); // settles any call a broken window would still start, so it fails below instead of hanging
  assert.equal(t.calls.filter((c) => c.index === 3).length, 1, "item 3 keeps its single call");
  const third = out[3]!;
  assert.equal(third.ok, false);
  if (!third.ok) assert.equal(third.error, t.find(3).error, "the first error is the one committed");
  assert.deepEqual(out.map((s) => s.index), [0, 1, 2, 3, 4, 5, 6], "the started items are committed, in order");
  assert.deepEqual(only(events, /^(start|retry) /), [0, 1, 2, 3, 4, 5, 6].map((i) => `start ${i}`));
  await unhandled.done();
});

test("stop() while a pull is pending: the pulled item is never started and the source is closed", async () => {
  const unhandled = watchUnhandled();
  const events: string[] = [];
  const gate = deferred<void>();
  async function* src(): AsyncGenerator<string> {
    try {
      for (let i = 0; i < 6; i++) {
        events.push(`pull ${i}`);
        if (i === 2) await gate.promise; // the window waits here for item 2
        yield `item${i}`;
      }
    } finally { events.push("source closed"); }
  }
  const t = controlled(events);
  const out: S[] = [];
  const w = inOrder(src(), 4, t.task);
  const done = consume(w, events, out);
  await flush();
  assert.deepEqual(only(events, /^(pull|start) /), ["pull 0", "start 0", "pull 1", "start 1", "pull 2"]);
  w.stop();
  gate.resolve(); // item 2 arrives after stop()
  await flush();
  t.settleIndex(0);
  await flush();
  t.settleIndex(1);
  await drive(done, t); // settles any call a broken window would still start, so it fails below instead of hanging
  assert.deepEqual(only(events, /^start /), ["start 0", "start 1"], "item 2 was pulled but never started");
  assert.deepEqual(out.map((s) => s.index), [0, 1]);
  assert.equal(events[events.length - 1], "source closed");
  assert.deepEqual(only(events, /^pull /), ["pull 0", "pull 1", "pull 2"], "nothing pulled after stop()");
  await unhandled.done();
});

test("a source that throws after 2 items: items 0..1 are committed, then the error", async () => {
  const boom = new Error("synthetic source failure");
  function* syncSource(): Generator<string> { yield "a"; yield "b"; throw boom; }
  async function* asyncSource(): AsyncGenerator<string> { yield "a"; yield "b"; throw boom; }
  for (const [name, src] of [["sync", syncSource()], ["async", asyncSource()]] as const) {
    const events: string[] = [];
    const t = controlled(events);
    const out: S[] = [];
    await assert.rejects(drive(consume(inOrder<string, string>(src, 4, t.task), events, out), t), (e) => e === boom, name);
    assert.deepEqual(out.map((s) => [s.index, s.item, s.ok]), [[0, "a", true], [1, "b", true]], name);
    assert.deepEqual(only(events, /^start /), ["start 0", "start 1"], name);
  }
});

test("an async source is pulled lazily, in order", async () => {
  const events: string[] = [];
  async function* src(): AsyncGenerator<string> {
    try { for (let i = 0; i < 9; i++) { events.push(`pull ${i}`); yield `item${i}`; } } finally { events.push("source closed"); }
  }
  const t = controlled(events);
  const out: S[] = [];
  await drive(consume(inOrder(src(), 3, t.task), events, out), t, (p) => p[p.length - 1]!);
  assert.deepEqual(values(out), sequential(9, () => undefined));
  assertLazy(events);
  assertWindow(events, 3);
});

test("empty input, a limit above the item count, and the limit clamp", async () => {
  const none = controlled([]);
  assert.deepEqual(await consume(inOrder([], 4, none.task), [], []), []);
  async function* emptyAsync(): AsyncGenerator<string> { /* nothing */ }
  assert.deepEqual(await consume(inOrder(emptyAsync(), 4, none.task), [], []), []);
  assert.equal(none.calls.length, 0);

  const startsBeforeFirstCommit = async (n: number, limit: number): Promise<number> => {
    const events: string[] = [];
    const t = controlled(events);
    const done = consume(inOrder(source(n, events), limit, t.task), events, []);
    await flush();
    const starts = only(events, /^start /).length;
    await drive(done, t);
    assertWindow(events, Math.min(Math.max(starts, 1), MAX_CONCURRENCY));
    return starts;
  };
  assert.equal(MAX_CONCURRENCY, 64);
  assert.equal(await startsBeforeFirstCommit(3, 64), 3, "more room than items: all start at once");
  assert.equal(await startsBeforeFirstCommit(100, 1000), 64, "clamped to 64");
  assert.equal(await startsBeforeFirstCommit(5, 0), 1, "0 becomes 1");
  assert.equal(await startsBeforeFirstCommit(5, -3), 1, "negative becomes 1");
  assert.equal(await startsBeforeFirstCommit(5, Number.NaN), 1, "NaN becomes 1");
  assert.equal(await startsBeforeFirstCommit(5, 2.7), 2, "fractions round down");
  assert.equal(await startsBeforeFirstCommit(100, Number.POSITIVE_INFINITY), 64, "infinity is clamped to 64");
});

test("errorCode: the error's code when it has one, else the error as text; never throws", () => {
  assert.equal(errorCode(fileErr("EACCES")), "EACCES");
  assert.equal(errorCode({ code: "EMFILE" }), "EMFILE");
  assert.equal(errorCode(new Error("plain")), "Error: plain");
  assert.equal(errorCode("text"), "text");
  assert.equal(errorCode(Object.assign(new Error("x"), { code: undefined })), "Error: x");
  assert.equal(errorCode(null), "null");
  assert.equal(errorCode(undefined), "undefined");
});

test("isFileHandleLimit is true for EMFILE and ENFILE only", () => {
  assert.equal(isFileHandleLimit(fileErr("EMFILE")), true);
  assert.equal(isFileHandleLimit(fileErr("ENFILE")), true);
  assert.equal(isFileHandleLimit({ code: "EMFILE" }), true);
  for (const other of [fileErr("EACCES"), fileErr("ENOENT"), new Error("EMFILE"), "EMFILE", null, undefined, { code: 24 }]) {
    assert.equal(isFileHandleLimit(other), false, String(other));
  }
});

test("parseConcurrency accepts a trimmed decimal integer from 1 to 64, else the fallback", () => {
  assert.equal(parseConcurrency("8", 3), 8);
  assert.equal(parseConcurrency(" 16 ", 3), 16);
  assert.equal(parseConcurrency("64", 3), 64);
  assert.equal(parseConcurrency("1", 3), 1);
  for (const bad of ["0", "65", "-1", "2.5", "x", "", "  ", "1e1", "+4", "0x8", undefined]) {
    assert.equal(parseConcurrency(bad, 3), 3, String(bad));
  }
});
