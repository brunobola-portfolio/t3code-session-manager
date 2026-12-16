# S7 / S8: rehome follow-up and settle backdating

## Purpose

Two constants in `src/t3/compat.ts` depend on how a live T3 Code behaves, and the code cannot know it:

- `FOLLOW_MODE` (`"refresh" | "revision"`, now `"revision"`): when a rehome copy's original grows, does T3 grow the same thread when `agentSessions.import` runs again, or must t3sm import a new revision and archive the old thread (the S5 merge)?
- `SETTLE_BACKDATE` (`boolean`, now `false`): does `thread.settle` honour an optional `settledAt`, so a thread can be settled "in the past"?

`test/e2e/followup.live.test.ts` measures both. Its three cases:

- **S7a.** Import a synthetic faithful transcript into a disposable `.spike/` project, append 2 records to the file, run `agentSessions.import` again.
- **S7b.** Same, but continue the thread in T3 first (`t3 thread send`), then append 2 records and import again.
- **S8.** Unsettle the thread, then dispatch `thread.settle` raw with `settledAt: "2026-01-01T00:00:00.000Z"` and read the stored `settledAt`.

No case fails on either outcome. Each prints one JSON line and removes everything it created (T3 projects, transcripts, roots). S7b spends one model turn.

## Run

```
env -u CLAUDE_CONFIG_DIR T3_E2E=1 node --test --test-timeout=180000 test/e2e/followup.live.test.ts
```

Needs a running T3 Code on Windows, with the claudeAgent instance reading `~/.claude`. Needs the owner's yes (it writes synthetic sessions into the real `~/.claude` and T3, then removes them). Without `T3_E2E=1` the file skips.

## Reading the output

Look for lines that start with `{"case":`:

| Line | Field | Meaning |
|---|---|---|
| S7a / S7b | `outcome` | `grew-same-thread`, `nothing-happened`, `error` (T3 refused the second import), `send-failed` (S7b only: `t3 thread send` failed, so nothing was measured) or `other` (for example a second thread appeared) |
| S7a / S7b | `before`, `after` | `roleCount` and `words` from `t3 thread show --json`; `threadsInProject` lists the thread ids in the project |
| S7a / S7b | `reimport` | what `agentSessions.import` returned (`importedCount`, `skippedCount`) or the error |
| S8 | `outcome` | `honoured` (stored `settledAt` equals the one sent), `ignored` (T3 stored another time, normally now), `rejected` (T3 refused the extra field), `no-settledAt-seen` |
| S8 | `sent`, `stored` | the two times |

## What each result means

- **FOLLOW_MODE.** Set `"refresh"` only if S7a and S7b both say `grew-same-thread`. In any other case (nothing happened, error, other, or S7a grows but S7b does not) keep `"revision"`: a thread continued in T3 holds records T3 wrote, and appending to the file behind them is not safe. S7b decides when they differ.
- **SETTLE_BACKDATE.** Set `true` only if S8 says `honoured`. For `ignored`, `rejected` or `no-settledAt-seen` keep `false`. Task 7 reads this flag.

## Results

Run on 2026-11-16 against T3 Code 0.1.10-nightly.20261113.4630 on Windows (claudeAgent instance):

- **S7a: `nothing-happened`.** The second `agentSessions.import` returned `importedCount: 0, skippedCount: 1`; the thread
  kept its 2 messages (the appended word was not there) and no second thread appeared.
- **S7b: `nothing-happened`.** The same after a turn sent in T3 Code (4 messages before and after).
- **S8: `honoured`.** Sent `2026-01-01T00:00:00.000Z`, stored `2026-01-01T00:00:00.000Z`.

So `FOLLOW_MODE` stays `"revision"` and `SETTLE_BACKDATE` is now `true`.

### S7a and S8 again on 0.1.14

Run on 2026-12-03 against T3 Code 0.1.14-nightly.20261203.5651 on Windows.

- **S7a: `grew-same-thread`.** A change from 0.1.10. The second `agentSessions.import` returned `importedCount: 0,
  skippedCount: 0`, and the same thread now held the appended turns (4 messages, both words). No second thread
  appeared. T3 Code now follows a grown transcript into its existing thread when it reads the file again.
- **S8: `honoured`.** Unchanged: after an unsettle, `settledAt` is stored as sent.

Nothing t3sm does relies on S7a's old answer: a merge or follow still writes a revision and archives the old thread
only after the new one is listed (the merge live test passed on the same build). A merge may now find the old thread
already showing the terminal turns; it is archived as before.

### S8b: settling an already settled thread again

Run on 2026-12-03 against T3 Code 0.1.14-nightly.20261203.5651 on Windows. A freshly imported thread is settled at its
import-time file time. `thread.settle` was dispatched again, without an unsettle first, with
`settledAt: "2026-01-02T00:00:00.000Z"`.

- **S8b: `ignored`.** The command returned `Success`, but `settledAt` stayed the import time and `unsettledAt` stayed
  null.

So re-dating a thread that is already settled needs the S8 order: unsettle, then settle with the date. That unsettle
also sets `unsettledAt`, so it is not done today. Threads imported before 0.7.0 keep the date they got.

### All four again on 0.1.14 build 5766

Run on 2026-12-07 against T3 Code 0.1.14-nightly.20261205.5766 on Windows. Every outcome matches build 5651:

- **S7a: `grew-same-thread`.** The second import returned `importedCount: 0, skippedCount: 0`; the same thread held
  both words.
- **S7b: `nothing-happened`.** After a turn sent in T3 Code, the second import returned `importedCount: 0,
  skippedCount: 1`; the thread kept its 4 messages.
- **S8: `honoured`.** `settledAt` stored as sent.
- **S8b: `ignored`.** `settledAt` stayed the import time.

So `FOLLOW_MODE` stays `"revision"` and `SETTLE_BACKDATE` stays `true`. The S7b run left its empty project folder
behind once: T3 Code still held it as the working folder of the turn it had just run, so the test's cleanup got EPERM;
it could be deleted a moment later.

### All four again on 0.1.15 build 5851

Run on 2026-12-07 against T3 Code 0.1.15-nightly.20261207.5851 on Windows. Every outcome matches builds 5651 and
5766: S7a `grew-same-thread` (the second import returned `importedCount: 0, skippedCount: 0`), S7b `nothing-happened`
(`importedCount: 0, skippedCount: 1`, the thread kept its 4 messages), S8 `honoured`, S8b `ignored`. `FOLLOW_MODE`
stays `"revision"` and `SETTLE_BACKDATE` stays `true`. The S7b run and one `apply` run hit the same EPERM on their
test folder during cleanup; both folders were deleted a moment later, and a second `apply` run passed clean.

### All four again on 0.1.17 build 6275

Run on 2026-12-16 against T3 Code 0.1.17-nightly.20261215.6275 on Windows. Every outcome matches build 5851: S7a
`grew-same-thread`, S7b `nothing-happened` (`importedCount: 0, skippedCount: 1`, the thread kept its 4 messages), S8
`honoured`, S8b `ignored`. `FOLLOW_MODE` stays `"revision"` and `SETTLE_BACKDATE` stays `true`. Clean-up left nothing
behind. It had not waited before on Node 24.11: `rmSync` there ignores `retryDelay`, so the tests now use the async
`rm`.
