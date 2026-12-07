// The ordered window: run up to `limit` tasks at once and hand their results over in input order.
//
// Item j starts only after item j - limit was committed: yielded, and the consumer came back for the next one. So
// which items have started is a function of the commits alone, never of the order tasks finish in, and a consumer
// that writes caches, journals or output at each commit produces exactly what a sequential loop would.

/** The most tasks one window runs at once; any larger limit is clamped to it. */
export const MAX_CONCURRENCY = 64;

/** A concurrency setting from the environment: a decimal integer 1..MAX_CONCURRENCY (trimmed), else `fallback`. */
export function parseConcurrency(raw: string | undefined, fallback: number): number {
  const text = (raw ?? "").trim();
  if (!/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return n >= 1 && n <= MAX_CONCURRENCY ? n : fallback;
}

/** The process (EMFILE) or the system (ENFILE) ran out of file handles: worth one retry with nothing else open. */
export function isFileHandleLimit(e: unknown): boolean {
  if (typeof e !== "object" || e === null || !("code" in e)) return false;
  return e.code === "EMFILE" || e.code === "ENFILE";
}

/** An error's `code` (EACCES, EMFILE...) when it has one, else the error as text: what discovery reports per file. */
export function errorCode(e: unknown): string {
  if (typeof e === "object" && e !== null && "code" in e && e.code !== undefined && e.code !== null) return String(e.code);
  return String(e);
}

export type Settled<T, R> =
  | { item: T; index: number; ok: true; value: R }
  | { item: T; index: number; ok: false; error: unknown };

/**
 * Single use: it wraps one generator, so a second `for await` (or one after an early exit) yields nothing. Call
 * `inOrder` again to walk the items again.
 */
export interface InOrder<T, R> extends AsyncIterable<Settled<T, R>> {
  /** Start nothing more (no pull, no task, no retry); the tasks already started are still committed, in order. */
  stop(): void;
}

export interface InOrderOptions {
  /**
   * A task that ran beside others and failed with an error this accepts is retried once, alone. The window reacts at
   * that task's commit, not when the error occurs (tasks before it are committed first): it starts nothing more, waits
   * for every started task to settle, runs it again with nothing else in flight and commits that second result
   * whatever it is. From then on the window runs one task at a time. After `stop()` there is no retry.
   */
  retryAlone?: (e: unknown) => boolean;
}

/**
 * `beside`: the window was wider than 1 when this task started, so others may have run with it. It does not record
 * whether any actually did; a task started at width 1 is never retried.
 */
interface Slot<T, R> { item: T; index: number; settled: Promise<Settled<T, R>>; beside: boolean }

function clampLimit(limit: number): number {
  if (Number.isNaN(limit)) return 1;
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(limit)));
}

/** Pulls one item at a time from a sync or async source, and closes it when the window leaves it early. */
function pullFrom<T>(items: Iterable<T> | AsyncIterable<T>): { next(): Promise<IteratorResult<T>>; close(): Promise<void> } {
  if (Symbol.asyncIterator in items) {
    const it = items[Symbol.asyncIterator]();
    return { next: () => it.next(), close: async () => { await it.return?.(); } };
  }
  const it = items[Symbol.iterator]();
  return { next: async () => it.next(), close: async () => { it.return?.(); } };
}

/**
 * Runs `task` over `items` with at most `limit` (clamped to 1..MAX_CONCURRENCY) in flight and yields each result
 * in input order. The source is pulled lazily, one item right before its task starts. A task that rejects or throws
 * synchronously is committed as `ok: false`; it does not stop the window (the consumer decides: `stop()` or leave the
 * loop). Leaving the loop early starts nothing more and settles every started task before `return()` resolves. An
 * error from the source stops the pulls; the items already started are committed, then the error is thrown.
 */
export function inOrder<T, R>(
  items: Iterable<T> | AsyncIterable<T>,
  limit: number,
  task: (item: T, index: number) => Promise<R>,
  o: InOrderOptions = {},
): InOrder<T, R> {
  let width = clampLimit(limit);
  let stopped = false;

  const launch = (item: T, index: number): Promise<Settled<T, R>> => {
    // Called right here, synchronously, so a synchronous throw is caught and the start is not deferred.
    let result: Promise<R>;
    try { result = Promise.resolve(task(item, index)); } catch (error) { result = Promise.reject(error); }
    return result.then(
      (value): Settled<T, R> => ({ item, index, ok: true, value }),
      (error: unknown): Settled<T, R> => ({ item, index, ok: false, error }),
    );
  };

  async function* run(): AsyncGenerator<Settled<T, R>, void, undefined> {
    const source = pullFrom(items);
    const running: Array<Slot<T, R>> = []; // started, not yet committed, in index order
    let nextIndex = 0;
    let sourceOpen = true;
    let sourceFailure: { error: unknown } | undefined;

    const fill = async (): Promise<void> => {
      while (!stopped && sourceOpen && running.length < width) {
        let step: IteratorResult<T>;
        try { step = await source.next(); } catch (error) {
          sourceOpen = false;
          sourceFailure = { error };
          return;
        }
        if (stopped) return; // stop() came while pulling: the pulled item is not started.
        if (step.done === true) { sourceOpen = false; return; }
        const index = nextIndex++;
        running.push({ item: step.value, index, settled: launch(step.value, index), beside: width > 1 });
      }
    };

    try {
      await fill();
      while (running.length > 0) {
        const head = running[0]!;
        let settled = await head.settled;
        if (!settled.ok && head.beside && !stopped && o.retryAlone?.(settled.error) === true) {
          width = 1;
          await Promise.all(running.slice(1).map((s) => s.settled));
          if (!stopped) settled = await launch(head.item, head.index);
        }
        yield settled;
        // The consumer came back: this item is committed, and only now may the window move on.
        running.shift();
        await fill();
      }
      if (sourceFailure) throw sourceFailure.error;
    } finally {
      // Settle every started task (their promises never reject), then close a source left early.
      await Promise.all(running.map((s) => s.settled));
      if (sourceOpen) { sourceOpen = false; await source.close(); }
    }
  }

  const generator = run();
  return {
    [Symbol.asyncIterator]: () => generator,
    stop: () => { stopped = true; },
  };
}
