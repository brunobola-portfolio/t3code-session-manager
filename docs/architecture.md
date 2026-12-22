# Architecture

t3sm is a command-line tool in TypeScript with no runtime dependencies. It runs beside T3 Code and talks to it only
through the surfaces T3 Code supports: its `t3` CLI (to get a session token), its WebSocket RPC API and a few HTTP
routes. It never opens T3 Code's database or edits its settings file. The facts below about T3 Code's importer were
read from its source and measured live in the spikes under [spikes/](spikes/).

## Why not a fork of T3 Code

T3 Code ships a nightly build every day and asks contributors to agree features with its maintainers first. A fork
would lose those updates and need daily maintenance. An external tool that uses the supported surfaces keeps working
across nightlies, and stops with a clear message (exit code 4) when a response no longer has the shape it expects,
before it writes anything.

## Pipeline

```
discover → plan → (review) → materialise → register → import in waves → verify → journal
```

1. **Discover** (`src/sources/`). One adapter per agent lists its sessions: id, folder, dates, message count, account,
   size and flags (`active`, `subagent`, `backup-copy`, …). Native adapters read exactly what T3 Code's scanner reads.
   Results are cached per file (size and time), so a second plan is fast.
2. **Plan** (`src/plan/`). For each session: the T3 Code project (one per existing folder), the instance (the account
   rules in [accounts.md](accounts.md)), and an action: `import`, `convert-import`, or `skip` with a reason. Copies of a
   session in two accounts are compared by content. The plan is written to `runs/<runId>/plan.json` and a readable
   `plan.md`. Besides those, only `config.json` (on the first run, from the discovered accounts) and the discovery
   cache are written, in the state folder; nothing outside it.
3. **Review.** You read `plan.md`; `apply --dry-run` runs every check against T3 Code (read-only) and prints what
   would be done. `apply` refuses a plan older than 24 hours or made against another T3 Code version (exit 2).
4. **Materialise** (`src/apply/materialize.ts`). Convert-mode sessions (OpenCode) are written as Claude Code
   transcripts in the project's account: `<account home>/projects/<encoded folder>/<uuid>.jsonl`, with a deterministic
   UUID v5 from the source id. A file t3sm did not write, or one resumed since, is never overwritten.
5. **Register** (`src/ops/accounts.ts`). T3 Code's default instance is pinned to `~/.claude` when its settings name no
   folder, missing instances are created with `server.updateSettings`, missing projects through T3 Code's API, and
   each new project's default instance is set. Each change is journaled with its previous value.
6. **Import in waves** (`src/apply/importer.ts`; next to it `exposure.ts`, `budget.ts` and `restore.ts`), described
   below.
7. **Verify.** After each wave the project's threads are listed; every planned session must have its thread
   `import:<instance>:<session id>`. A session T3 Code did not take is retried once in a later wave, then reported
   with a reason. If threads cannot be listed, no further wave starts.
8. **Journal** (`src/core/journal.ts`). `~/.t3code-session-manager/journal.jsonl`, append-only: the base of `sync`,
   `runs` and `rollback`.

## What T3 Code's importer does, and why waves

From [spike S2](spikes/S2-import.md): `agentSessions.import` takes a project, and imports the transcripts whose
recorded folder is that project's folder **and** whose file time is within the last 30 days, at most 100 per call. It
uses the list from the last `agentSessions.scan`, so a scan must run after file times change. Re-importing is
idempotent. Up to 0.1.10 it never appended messages to a thread that already existed; since 0.1.14 it grows a thread
whose transcript grew, unless the thread was continued in T3 Code ([spike S7](spikes/S7-followup-and-backdate.md)).

So to import an old session, its file time must be inside the window for one scan and one import. And because the
import takes every eligible transcript of the project, from every account, anything else in the window would be
imported too.

### The file-time rule

For each wave (at most `batch.projectsPerWave` projects, at most 90 sessions of a project):

1. **Re-check.** Each file is stat'ed again. One that changed since planning, or was written in the last 10 minutes,
   is left alone this run. A file another program keeps locked (EBUSY, EPERM, EACCES) is retried after 100, 300 and
   1000 ms; still locked, it holds its project for the run (`file-busy`) and the other projects go on.
2. **Hold.** If any transcript of a wave's project is in use (written in the last 10 minutes), the whole project waits
   for the next run, because T3 Code would import it now. A project held from the start of the run is still created,
   empty, with its default instance (creating a project imports nothing: spike [S6](spikes/S6-organize.md)); `apply`
   and `sync` name the conversation that holds it, its title and how long ago it was written.
3. **Journal, then bump.** The original access and modification times of every file about to move are appended to the
   journal **before** any change. A file up to 20 days old keeps its own time, so T3 Code dates its thread by the
   conversation; an older one moves to just below that 20-day floor, in the original order. A retry moves the file to
   just before now, where T3 Code's newest-first header budget always reaches it.
4. **Park.** Every other transcript T3 Code could see for those projects (mirror and backup copies, excluded ones,
   sessions of later waves, sessions of the project's linked git worktrees planned into another project, files that
   appeared since planning) gets a file time **7 days in the future**. T3 Code skips future times (S2 §3), which was
   verified live with a synthetic file. T3 Code reads metadata newest first, so parked files are read before the
   bumped ones and spend the same 64 MiB per source: a wave whose bumped and parked cost would pass 56 MiB takes fewer
   projects (one project over it on its own goes alone, with a warning line).
5. **Scan, import, restore.** One scan, one import per project, then every bumped and parked file gets its original
   times back (in `finally`, also on errors and on Ctrl+C), and the restore is journaled. A file written during the
   wave is never moved backwards.
6. **Clock check.** T3 Code judges file times with its own clock when it imports. Before the scan and before each
   import call, t3sm reads the clock again: more than 30 minutes past the bump (the machine slept) or earlier than
   before (the clock was set back) stops the wave there. Its files are restored as usual and its projects not yet
   imported wait for the next wave or run. The 7-day lead covers a suspend during a single call.

**Why the future and not the past.** An earlier design parked files 31 days in the past. Claude Code deletes
transcripts by file age (its `cleanupPeriodDays`, 30 days by default), so a crash at the wrong moment could have left
a parked file old enough to be cleaned up for good. A future time cannot be selected by that cleanup. The cost: until
the times are restored, `claude --continue` may pick a parked session, because it looks newest.

### Journal and recovery

Every writing command first takes the lock, then restores any file time a previous run left moved (for example after
a crash or a power cut), and only then contacts T3 Code. This runs even while T3 Code is closed. The rules:

- the earliest original time recorded for a file wins, across runs;
- a file whose time is no longer the one t3sm set (you edited it since) is never moved back;
- a file that is gone is reported and marked done;
- `t3sm doctor` reports leftovers (`pending-mtimes`), and `t3sm doctor --repair` restores them. `--repair` also deletes
  the old temporary files of t3sm's own writes (`tmp-leftovers`, `src/ops/tmpLeftovers.ts`: `<name>.<pid>.<12 hex>.tmp`
  older than ten minutes, in the state folder, its `runs/`, `cache/` and `logs/`, and each run's folder in `runs/`
  (where `plan` and `sync` write the plan), never deeper, never through a link and never in an agent's folder). Those
  are the only writes `doctor` does.
- A journal line that cannot be parsed is skipped, never fatal: `runs` and `rollback` read past it.
  `Journal.lastReadUnreadable` counts the damaged lines and a last line cut short by a killed run (that cut line stays
  mid-file once the next entry is appended); `rollback` prints one notice on stderr with it, and `doctor` shows it as
  information (`journal-damaged-lines`, status `info`: never a warning, no repair). A journal append that fails on a
  system error (a full disk, a read-only folder) before a wave moves any file time throws `JournalWriteError`: the run
  stops before that step moves a file time, naming only the error code. A file time already moved stays in the journal,
  and the next run's recovery puts it back.

A run interrupted with Ctrl+C restores the current wave and stops (a second Ctrl+C says so, a third restores at once
and exits 130). Run `t3sm apply` again to continue: what is already in T3 Code is skipped.

The journal only grows. `t3sm journal compact` (`src/core/compact.ts`) drops the `mtime-bump` / `mtime-restore`
entries of runs that ended long ago with nothing pending (no bump left unrestored in any run touching their paths, no
import attempt without an outcome, a run-end, not the newest run): recovery and `pendingMtimePaths` read only pending
bumps, and `listRuns` ignores both kinds, so every reader computes the same. Every other line is kept byte for byte.
It appends its run-start, writes the whole journal to `journal.<run>.bak.jsonl` (exclusive create, fsync), writes the
result to a temp file (fsync), checks it against the original (same non-file-time entries in order, same pending
bumps, same corrupt-line count) and that no append slipped in, then renames it over `journal.jsonl`. A crash at any
point leaves the old journal (plus, at worst, an unfinished compaction run and a backup) or the new one.
`t3sm tidy` runs this fold too, and also removes old run folders (next section).

### Keeping the state folder small

The journal and the run folders only grow, so `t3sm tidy` (`src/cli/commands/tidy.ts`) trims them, by hand and never
unattended (safety invariants 3, 6, 12 and 13 stay as written). To delete, it takes the lock, recovers pending file
times, plans, shows the preview, asks (unless `--yes`), then runs the runs step and the journal step. The preview
without the lock is only for `--dry-run`, or off a terminal or with `--json` when `--yes` is missing; it plans before
any recovery, so it may keep more than a real run would.

- **Measuring** (`src/core/stateSize.ts`). One `lstat` walk of the state folder, split into the journal, the journal
  backups, the run folders, the cache, the logs, the T3 Code thread memory (`t3-sessions.json`) and the rest. A link (a
  symlink, a Windows junction) counts 0 and is never followed, so a link pointing out of the state folder adds nothing.
  Sizes use binary units (1 MB = 1024²) and stay correct above 4 GB.
- **Which run folders are t3sm's own** (`src/ops/runFolders.ts`). A name must be a run id with a real date
  (`YYYYMMDD-HHMMSS-xxxx`), and the folder must hold only regular files named `plan.md`, `plan.html` or `plan.json`, or
  the temp leftover of one of them (`RUN_TMP_RE`: `plan` and `sync` write nothing else there). A subfolder, a link or
  any other file keeps the folder. This is the proof for invariant 6.
- **Which may go** (`src/ops/tidyPlan.ts`, pure). Age comes from the run id (UTC), never the folder's mtime; a future
  id is young. A folder is removed only when it is older than 30 days, holds no file written in the last 10 minutes
  (`ACTIVE_WINDOW_MS`, a future time included: a plan written under a clock set back has an old id; the only use of a
  file time here), not among the 20 newest, not the folder
  `latestPlan` returns (what `apply`, `status` and the others read) nor the newest one holding a `plan.json`, and its
  run is not held by the journal: a pending file-time bump, a malformed bump or restore entry, a run id named in a line
  that cannot be parsed (or, for a line naming none, the run of the nearest readable entry before it), and the plan an
  `apply <id>` run started from. A cut line stays in the journal for good, so a damaged journal is not refused as a
  whole; one that cannot be read at all skips the step.
- **Deleting** (`src/ops/tidy.ts`, the only module that deletes, and only the tidy command imports it). One folder at a
  time: `plan.json` first (a half-deleted folder never looks like a complete plan), then the other listed files, then a
  non-recursive `rmdir`; `ENOTEMPTY` keeps the folder. Right before each unlink and the `rmdir` it re-checks that the
  entry is still a real folder inside `runs/` (`realpath`, compared through `pathKey`), and stops at the first check
  that fails. This narrows the window in which a folder swapped for a junction could be deleted through; it does not
  close it: a swap between a check and the call right after it is not seen. A failure on one folder is reported with its
  code and the others go on; the command then exits 1, as it does when it stopped inside a folder after removing some
  of its files. A folder found gone at the end, after tidy removed every file in it, counts as removed. A cloud
  placeholder file (OneDrive) reads as a link or as a file t3sm did not write, so its folder is kept; that was not tried
  on a real placeholder.
- **Not journaled.** The runs step writes nothing to the journal, so it is not in `t3sm runs`, `t3sm rollback` cannot
  undo it, and `latestRunId`, compaction and rollback are unaffected. The folders hold only old plans.
- **The journal step** is `compactJournal` with its default 90 days, run only when the fold saves at least 1 MB
  (`TIDY_WORTH_BYTES`): every fold keeps a full `journal.<run>.bak.jsonl` that t3sm never deletes, so a small fold would
  make the state folder larger. `journal compact`'s own rules are unchanged.
- **The size items** share one read-only report, `inspectDisk` (`src/ops/tidyPlan.ts`). `status` shows information
  (never `needs-you`, so exit 10 does not flip) when the state folder is over 100 MB or `journal.jsonl` over 20 MB and
  tidying would free at least 1 MB, a note when the discovery cache dropped entries, and one when `t3-sessions.json` is
  over 5 MB. `doctor` has `state-size` (ok, or information past a limit) and `t3-sessions-size` (a warning above 5 MB:
  t3sm does not trim that file on its own, it drops entries only when it sees T3 Code start over, so a large one means
  something grows unexpectedly).

**The discovery cache has a ceiling** (`createDiscoveryCache`, `src/sources/cache.ts`). The files in `cache/` are
rebuildable, so when the folder passes 50 MB the cache being saved drops entries, the transcripts written longest ago
first (lowest `mtimeMs`, then path), until it fits `max(8 MB, 50 MB minus everything else in cache/)`: a single cache
over the ceiling keeps at least 8 MB, so it never ends empty, and the newest entry always stays. `follow.json`,
`merge.json` and the OpenCode copies are never dropped. The same atomic write records `evicted: { at, entries }` before
`entries`; a save that fits clears it, and `status` reads it from the file's first bytes and shows one note while the
newest `at` is under 24 hours old. Nothing is dropped in a read-only environment. This is the one automatic removal, the
writer's own hygiene of rebuildable data (spec 3.2; invariant 13 is unchanged).

The cost: while a cache stays over its budget, every cycle finds the dropped transcripts missing from it, reads them in
full again (not a `stat`) and writes the file with a fresh `at`. The 8 MB floor bounds it, and in practice it does not
happen: the whole cache of the machine this was measured on took about 2.6 MB, some 19 times under the ceiling. A
measurement or eviction error is silent, and the ceiling is then not enforced for that save.

**Unattended code never imports `tidy.ts`.** `test/safety/boundaries.test.ts` pins that only `src/cli/commands/tidy.ts`
imports the executor and that the watcher, `sync`, automatic updates and following import neither. It checks direct
imports only: `src/ops/sync.ts` imports a type from `src/cli/main.ts`, which imports every command, so the static
import graph from `sync` still reaches `tidy.ts` that way (the type import is erased when Node runs the code).
Loading each command only when it runs (planned for 0.8.0) will make the graph match the rule.

### The lock

`<state>/lock` holds one run at a time on a machine. A second run exits 0 without touching anything, so a scheduled
`sync` and a manual `apply` never overlap. A lock left by a process that is gone is taken over, and so is one whose
run started before the machine's last boot (its process cannot have survived the restart, even if Windows has since
given its pid to another program). The lock records the machine's uptime; a lower uptime now means a restart since,
whatever the wall clock did (a lock from an older t3sm, without it, is judged by its pid only). One from another
machine (shared state folder) is never taken over.

## Exposure, mirror copies and holds

The set of files T3 Code could import for a project, the **exposure**, is computed per wave from fresh listings of
every instance's folder, not from the plan: new files count too. That is why mirror copies are a warning, not a
refusal, for `apply`: they are parked while their project imports. `t3sm dedupe` is still recommended, because T3
Code's own Welcome import ignores t3sm and could pick a stale copy up later.

## Conversions

Convert-mode adapters implement `read()`, returning a canonical transcript (user and assistant text, each
tool call as a `ToolStep`, local media shown, other attachments named). T3 Code's importer keeps only text and drops
native tool blocks, so the writer renders each run of steps as one closed `<details>` section
(`src/sources/toolSteps.ts`) and writes the conversation's own title as an `ai-title` record. The Claude writer turns it into records T3
Code and `claude --resume` both accept (spike [S3](spikes/S3-conversion.md)): a hidden provenance record first, then
the conversation, chained by `parentUuid`. The file's time is the session's last activity, but never in the future and
never older than 20 days, so a converted file never starts inside Claude Code's cleanup zone (30 days by default); the
chosen time is journaled. Merge revisions follow the same rule. The file then goes through the same waves. The OpenCode
adapter never opens OpenCode's database: it copies it, keeps only the conversation tables in a fresh file, and opens
that read-only ([harnesses.md](harnesses.md#opencode-convert-mode)).

A Claude conversation from a folder T3 Code refuses (the home folder, `~/Documents/Codex`, ...) is not converted but
copied whole (`src/apply/copyTranscript.ts`): every line kept, only `cwd` and `sessionId` swapped into the target
project, plus a provenance record at the end (spike [S6](spikes/S6-organize.md)). It is written, journaled
(`file-written` with `rehomeOf`, the original as copied), refreshed, imported through the same waves and rolled back
exactly like a conversion; the original is only read, and waits while it is in use. Once T3 Code holds the copy, a
later change to the original (or work on the copy outside T3 Code) is noted `continued-after-rehome`. `sync` then lets
the copy follow its original (`src/ops/follow.ts`, whatever `sync.autoMerge` says): when the original grew, the copy
is untouched since t3sm wrote it and neither file was written in the last 10 minutes, the grown original is copied
again as a revision (`<revisionUuid(first copy id, original size)>.jsonl` in the same folder), imported as a new
thread that gets the old thread's title and settled state, and only then is the old thread archived, with the same
write, import and archive steps (and journal entries) as a merge, plus `followed`; at most `FOLLOWS_PER_CYCLE` (10) a
cycle. A copy that was itself continued is a conflict: nothing is written, `sync` reports it. A compacted original is
refused (`compacted`). `FOLLOW_MODE` (`src/t3/compat.ts`) can switch to rewriting the copy in place and importing it
again, if spike S7 shows T3 Code growing the same thread; it is `"revision"` until then.

## Folder categories and rehome copies

The planner (`src/plan/folders.ts`, `categories.ts`) classifies the folder of every session before it decides
anything: `project` (an ordinary folder, imported as before), `home`, `t3-refused` (Downloads, `Documents/Codex`,
T3 Code's own folders, the exact temp folder: T3 Code rejects them as projects, per version, in `src/t3/compat.ts`),
`temp`, `system` and `missing` (`cwd-missing`). Sessions are also `automated` (the first record's `entrypoint`
starts with `sdk-`) or `human`. The planner never plans a native import from a folder T3 Code refuses.

Each category has a decision in `config.json` (`organize.folders`, `organize.sessions`): `import`, `skip` or
`rehome`. Until a category is in `organize.decided` its sessions are skipped as `undecided`, and `t3sm start` asks.
The order is fixed: an `automated` session is decided by `organize.sessions.automated` alone (a folder override never
imports it), then `organize.overrides`, then the category. A `rehome` session goes to the project it worked in,
inferred from the paths in its tool calls (`src/plan/rehome.ts`: at least 60% of the paths and at least 5 hits, and
only a project that exists in T3 Code or in the plan), else to the General folder; the copy itself is described under
Conversions. The destination is read from the transcript only for a session that will be imported (a copy already in
T3 Code is never read again). A `rehome:<folder>` override must name an absolute folder T3 Code accepts
(`config.json` validation) and, in the plan, not a temp or system one either; otherwise its sessions are skipped with a
warning. When an interactive `t3sm apply` finds a destination folder missing on disk (the General folder, an override's
folder), it checks the folder's category, creates it before writing the copies and journals `folder-created`;
`rollback` removes such folders, deepest first, only while they are empty. A folder it cannot use or create fails only
its own sessions ("cannot create <folder>: <reason>"). `sync` never creates one (invariant 13).

A session of a linked git worktree is imported into the project of its main checkout, as T3 Code 0.1.11 and later do
on their own (AgentSessionScanner `belongsToRoot`: the thread records the worktree and its branch). The planner reads
the worktree's `.git` file and the `commondir` git keeps (`src/core/worktree.ts`, never git itself) and plans the
session with `projectRoot` set to the main checkout and `worktree` set to its own folder; the main checkout's project
takes its account from those sessions too. A conversion or an orphan's copy is still written for the worktree (its
`cwd` and Claude project folder, so `claude --resume` there finds it on its branch) and imported with the main
checkout the same way; a rehome copy goes to its target. A session keeps its own folder as its project when T3 Code is
older or its version cannot be read, when T3 Code already has a project for the worktree folder (its history stays in
one place), and when the main checkout is gone, excluded or not a `project` folder. A session already in T3 Code counts
the project T3 Code holds it in, never the worktree folder. In the importer a session planned into the main checkout's
project is one of that project's own items; one planned into the worktree's own project waits for a later wave,
because T3 Code would import it with the main checkout.

## Sessions started in T3 Code

A Claude transcript whose **first** record carrying `entrypoint` says `t3-code` was started in T3 Code
(`startedIn: "t3"`); an imported session later continued in T3 Code has such records too, but not first, and stays an
ordinary session. The transcript may name its T3 thread in T3 Code's handoff text (`Thread: <uuid>`). The planner
(`src/plan/planner.ts`) concludes, in this order:

- **held**: the handoff's thread is listed (active or archived, any instance), or a listed thread holds the session,
  by its list entry or by what t3sm remembers of its detail (below): skipped as `already-in-t3` with the note
  `started-in-t3`, and never given a file-time bump (it used to take slots in T3 Code's 100-per-call window). So is
  one with no handoff thread whose `t3sm recover` copy has a thread (same skip, note `recovered`);
- **names a thread, and it is gone** (T3 Code still ties the session to it and refuses to import it again): orphaned.
  Until the `orphaned` question is answered it waits as `undecided`; with `organize.sessions.orphaned: "copy"` (the
  default answer) it is brought back as a faithful copy with a new session id, through the same copy path as a rehome
  copy (in its own folder, or the rehome target when T3 Code refuses that folder); with `"skip"` it is reported as
  `orphaned-in-t3`;
- **names no thread, proven deleted**: skipped as `deleted-in-t3`, never copied and never asked about, whatever
  `organize.sessions.orphaned` says; `t3sm recover <id>` brings it back as such a copy;
- **names no thread, otherwise**: skipped as `t3-native-unknown` and never copied by itself, so a live conversation is
  never duplicated.

t3sm never opens T3 Code's database to decide this, not even to read. A copy t3sm wrote keeps the original's records
but is recognised as t3sm's own and never treated as one of these.

### The sessions behind T3 Code's own threads

T3 Code's thread lists usually do not name the session behind a thread it started. `heldThreads`
(`src/ops/threadSessions.ts`) therefore reads `GET /api/orchestration/threads/:threadId` (scope `orchestration:read`),
one thread at a time, and keeps only the ids in `projection.providerThreads[]` of driver `claudeAgent`, strength
`strong` and UUID form.

- **Which threads.** Listed threads, active and archived, that are or were on a Claude instance. An `import:` thread
  only when its `providerInstanceHistory` has two or more entries, one of them Claude. A thread whose list entry shows
  it never had a provider thread (`activeProviderThreadId` null, history empty) counts as read without a request.
- **When.** A thread is read when the memory does not hold it at the list's current `updatedAt`. Changed threads go
  first, then new ones, then the ones that failed. Unattended `sync` reads at most 100 per cycle, its plan and the
  re-check before orphan copies together.
- **Failures.** A read that fails, passes the 64 MiB cap, times out or does not decode leaves that thread unread and
  never aborts (the one exception to strict decoding). A 404 leaves it unread until the next list. After 5 reads in a
  row that cannot reach T3 Code the reading stops. A detail that does not decode or passes the cap is not requested
  again until the list shows another `updatedAt` for the thread or 24 hours have passed: it stays unread, counts as
  one that could not be read and uses none of the 100. The other failures are tried again on the next run.
- **Memory** (`src/core/t3Sessions.ts`, `<state>/t3-sessions.json`): T3 Code's `environmentId`, and per thread the
  `updatedAt` it was read at, the read time, every session id it has named, a failure mark (for a detail that did
  not decode or was too large, also when it failed and the `updatedAt` it failed at) and a gone mark. It is saved
  every 10 reads, at the end, and when the reading throws. A save re-reads and merges under a lock of its own
  (`t3-sessions.lock.d`: a thread's ids are united, the rest is the entry read later; a failed first read counts as
  never read, so any good read wins over it) and is skipped when that lock is busy. A missing, unreadable or corrupt file, or another `environmentId`, is an empty memory; the next run that
  reads threads saves a fresh file over a corrupt one, with no message (the repair: it holds only ids and times that are
  read again), and a dry run leaves it alone. Without an `environmentId` nothing is read or concluded, and every thread
  to be read counts as one that could not be read.
- **Gone threads and resets.** A run that saves marks a remembered thread gone when its listing lacks it, with the
  time that listing started, and clears the mark when the thread is listed again by a listing that started no earlier
  (also when saves of two runs merge); a thread read since the listing started is never marked. A listing that is
  the first to miss more than 20 threads, and more than a quarter of those not marked, is taken for a reset: those
  entries are dropped and prove nothing. Threads marked earlier count on neither side, so deletions spread over many
  runs never add up to a reset, and they still prove deletions.
- **Proven deleted.** At least one remembered thread named the session, every one of those is gone from the lists (one
  read since this listing started does not count as gone), no listed thread names it, and every thread to be read has
  a current read.
- **Refused copies.** A copy t3sm wrote (a conversion, or a rehome copy of a session from a folder T3 Code refuses)
  that T3 Code never took is found from the journal, the listed threads and one file check per copy
  (`src/ops/refusedCopies.ts`). A copy counts while its run is at most 30 days old and at least 10 minutes past its
  end (a run with no end entry: 6 hours after its start). It is not listed when any listed thread holds it
  (`import:<instance>:<copy id>`, its native session id or a remembered session id), when the copy's session id is
  proven deleted, when the journal says it was imported, when its run was rolled back, a follow refreshed it, its
  file is gone, or it is a cloud, merge, follow or `recover` copy. `plan` and each sync cycle record the result in
  `plan.json` and the sync look (harness, ids, folder name and `unread`, never a path). That record is computed
  before the cycle's own imports, so `status` filters it again through the journal when it reads it; `doctor`
  computes it live: it lists the threads and reads their details from the memory only. While some thread is
  unread, `unread` says so and `doctor` gives information instead of a warning.
- **Who reads.** `plan`, `sync`, `start`, `recover`, `merge`, `cloud pull` and the re-check of `apply` before it
  writes orphan copies read and save. `sync --dry-run`, `recover --dry-run`, `recover --deleted`,
  `cloud pull --dry-run`, a `merge` that only lists, `projects` and the cloud step of `t3sm start` read without
  saving. `apply`'s first checks (all that `apply --dry-run` runs), `merge`'s removal of unused revisions and
  `follow` use the memory only and request no detail. `doctor` also uses the memory, except that its refused-copies
  check may request up to 40 details (`DOCTOR_DETAIL_LIMIT`) for threads still unread; it saves nothing.
- **Limits of a remembered id.** It only says that T3 Code holds the session: it never picks a thread to write to,
  archive or swap, and never counts a project. What an import wave hides from T3 Code's importer is decided from the
  list alone, so a replaced or deleted session t3sm remembers never reaches the import window.
- **What stays unknown.** A thread deleted before it was first read, and a session T3 Code replaced in place (`/clear`,
  a fresh session after a failed resume) before the first read or between two reads, or inside an `import:` thread
  that never changed agent.

## Decisions are a gate

Questions about what to bring in (home folder, refused, temp and system folders, automated sessions, orphaned
sessions) are answered once and kept in `organize.decided`. Every plan lists the open ones (`decisionsPending`). In the
guided assistant they are a gate, not a step: whenever a step has a fresh plan with open questions, the assistant
goes to the Decisions step first ("N new questions before the import") and comes back. `apply` and `sync` never
import an undecided session; `sync` records the count per question (`undecided` in `sync-status.json`) and
`t3sm status` turns it into a "needs you" item with `t3sm start`.

## Organize flow

`t3sm organize` (`src/organize/`) is a separate pass over what is already in T3 Code, never part of `apply`:

1. **Read.** One snapshot of T3 Code (`GET` shell and projects) and the journal. Only threads whose id starts with
   `import:` and projects with a `project-created` journal entry are candidates; native T3 Code threads are never in
   the list. Pinning is the one change that may involve any project.
2. **Plan** (`plan.ts`, pure): one line per kind (archive automated, titles, history, pin, delete empty), each with
   a count, a reason and its undo. A thread or project whose state differs from what t3sm last set (a journal entry
   exists and T3 Code shows something else) is skipped for good: the user's choice wins. An empty project is never
   deleted when t3sm created it in the last 24 hours or its sessions still wait to import (the latest plan's imports
   not in T3 Code yet, or a project `sync-status.json` lists as held): `apply` creates a held root's project empty.
3. **Confirm.** Summary, then a question (`d` opens the review list; unchecked changes are dropped). `--dry-run`
   stops here and writes nothing.
4. **Apply** (`apply.ts`) through supported surfaces only: `orchestration.dispatchCommand` (archive, settle and
   unsettle with `reason: "user"`, titles), the project API (`POST /api/projects/mutate`) and `server.updateSettings`
   (`--auto-settle <1..90|off>`). A `run-start` entry goes in the journal before the first change and each change is
   journaled with what it replaced as soon as T3 Code accepts it; if the journal cannot be written the run stops. Before
   each change t3sm re-reads T3 Code and skips what no longer matches the plan. A command T3 Code refuses is counted and
   skipped. One run, under the lock.
5. **Undo.** `t3sm organize --undo [<run>]` and `t3sm rollback --run <run>` run the same code: they revert a change
   only where T3 Code still shows what t3sm set. A deleted empty project is re-created.

The history step (`src/organize/history.ts`) applies the per-project rule (spec §5.2). A thread's activity date is
T3 Code's own inactivity clock: the latest of `latestUserMessageAt`, `latestRunRequestedAt`, `latestRunStartedAt` and
`latestRunCompletedAt`, else `createdAt`; a date in the future counts as now. Every thread active in the last `days`
is shown (`thread.unsettle`); if the project then shows fewer than `minPerProject` (every shown thread counts: native,
pinned and rehome copies too), the most recent settled imported ones are shown until it does; every other imported
thread is settled (`thread.settle`). Only imported threads move, and a thread whose state differs from what t3sm last
journaled is the user's choice and is never moved again. Unsettles come before settles, both oldest activity first, so
the Settled shelf and the working shelf end up in history order. `--history` and `--min` override `organize.history`
for one run. T3 Code's `thread.settle` schema has an optional `settledAt` that would date the settle in the past;
`SETTLE_BACKDATE` in `src/t3/compat.ts` says whether t3sm sends it, and it stays `false` until the live spike S8
([S7-followup-and-backdate.md](spikes/S7-followup-and-backdate.md)) shows T3 Code honours it. Until then the
oldest-first order is what keeps the shelf in history order.

T3 Code's own auto-settle setting (`sidebarAutoSettleAfterDays`, 1..90 or off) covers the threads started in T3 Code.
It changes only with `--auto-settle <1..90|off>` (a journaled, reversible change); the guided assistant offers to set
it to the same days, or, when `days` is above 90 or `"all"`, to leave it or turn it off.

## Merge revisions

T3 Code continues an imported thread from the last message it knows. Turns added later in a terminal sit on a branch
it never sees (spike [S3](spikes/S3-conversion.md) §6). `t3sm merge` ([S5](spikes/S5-merge.md)):

1. **Finds candidates on positive evidence only:** a session t3sm imported whose file grew since, where a visible
   message after the imported size was written by another entrypoint than T3 Code (`entrypoint` other than
   `"t3-code"`). Records without an entrypoint prove nothing. Sessions idle for less than 10 minutes wait.
2. **Writes a revision:** a new file `<revision uuid>.jsonl` next to the original, with a provenance record and the
   branch `claude --resume` would continue, root to leaf. The UUID is derived from the session id and size, so a
   re-run produces the same file. The original is never edited.
3. **Imports it** through the same waves as a new thread, and only once that thread is listed, **archives the old
   thread** (`thread.archive`, reversible).
4. **Refuses** what it cannot copy whole: compacted sessions (`/compact` after the import), broken chains, corrupt
   lines inside the branch. Terminal work on a side branch (not the one `claude --resume` continues) is listed with
   a `claude --resume <id>` hint and never merged; `sync` and `doctor` report it too.

Conversations copied from a folder T3 Code refuses (`continued-after-rehome`, see Conversions) are never merge
candidates: `t3sm merge` lists them as skipped (`rehomed-copy`); `sync` follows them instead.

`t3sm rollback --run <id>` deletes an untouched revision, unarchives the old thread and archives the revision's
thread. A revision you continued since is kept. Rollback never leaves a session without an active thread. Threads of
plain imports are only archived when you ask (`--archive-threads`). `sync` only counts candidates unless
`sync.autoMerge` is `true`.

## Cloud sessions

`t3sm cloud` lists the sessions of claude.ai/code and the Claude app through the user's own `claude` (its control
requests, with each account's own sign-in; t3sm never holds a token). `t3sm cloud pull` fetches a session's entries,
puts the code on its branch in a worktree, writes the conversation as a local transcript of the right account and
imports it through the same waves as any session.

A session pulled before is compared by uuid, not by time: the cloud's newest turn already in the local file means
nothing to do. Otherwise:

1. **Only the cloud went on:** the new turns arrive as a revision (the same form as a merge revision), named from the
   cloud session and its newest turn, so a re-run writes the same file. The new thread takes the old one's title and
   active or settled state; the old thread is archived only once the new one is listed.
2. **Both went on:** the revision is joined. The local chain `claude --resume` continues comes first, then an
   `isMeta` note for Claude (each side ran without seeing the other; where the code stands), then the cloud's turns
   after the last turn both share. Turns are never interleaved by time. uuids are kept, so a later pull finds the
   common point again.
3. **A join could lose a turn** (a broken chain or a second local branch, no common point after a cloud compaction, a
   tool call left open where the two sides meet): the cloud copy becomes a thread of its own, "<title> (cloud)",
   and the local one is left as it is.

A thread the user archived stays archived and `--all` leaves it out. The joined file never takes `t3-code` as its
first entrypoint, since that would make the planner treat it as started in T3 Code.

The code moves forward only when that is lossless and the checkout is t3sm's own (a `cloud-checkout` journal entry
names it): HEAD on the session's branch, nothing uncommitted or untracked, and the branch only behind the cloud. The
move is journaled (`cloud-code-forwarded`, the commit it started from) before
`git merge --ff-only --no-overwrite-ignore` runs. Rollback lists it and never moves code back. Anywhere else, the
user's own checkouts included, the pull only reports how many commits each side has.

## Sync and the watcher

`t3sm sync` is one unattended cycle: fresh plan, apply without asking, under the same lock. It never creates
instances, never quarantines or dedupes, never overrides a default you set in T3 Code, holds sessions that have a
mirror copy in the window, waits for projects in use, does not retry a failed session until it changes, and refuses
to import more than `sync.maxUnattendedImports` sessions (default 200) in one cycle. With nothing to import and no
project default to set, it writes no run folder, and journals no run unless the daily history pass, a follow or a
merge writes something. Each cycle appends one line to `<state>/logs/sync.log` (counts only, never titles or paths; a
failed one ends with the closed words `step=` and `reason=` of a T3 Code sign-in failure, and `errno=` of a system
error, never a message); a cycle whose plan drops a T3 Code reset (see Sessions started in T3 Code) also appends one
`t3-reset` line before its own.

What `sync` may do with the organize settings (safety invariant 13, approved on 2026-11-14) stays narrow, and it never
asks a question. Sessions of a category nobody has answered yet are not imported; they are counted per question and
`needsAttention` says so. A new project folder is created as before, with its clean name. After an import it archives
and retitles **only the threads that import just made**, and applies the history rule to every imported thread of the
projects that got new ones; once a day (24 h after `lastHistoryAt` in `sync-status.json`) it applies the rule to every
project, also on a cycle with nothing to import. While T3 Code's own auto-settle option is on (read, never changed), the
rule also marks the imported conversations it keeps for the minimum per project, once T3 Code's option could reach them
within a week (recent ones included): an unsettle that gives them the "active" override, so T3 Code's option never puts
them away (spec §5.2, owner-approved). A recent conversation beyond the minimum is not marked: if T3 Code's option is
shorter than the rule and puts one away, the next pass shows it again. A mark sets T3 Code's `unsettledAt`, which moves
the conversation in its working-shelf sort; it cannot be undone (an undo reports it as kept). At most 200 history
changes per cycle (`HISTORY_PER_CYCLE`): the first pass after an upgrade continues over the next cycles. All of it in
the cycle's run and under the same lock, so `t3sm rollback --run <run>` undoes the import and the organize changes
together. It writes a copy of a conversation from a folder T3 Code refuses **only to a destination that already exists
in T3 Code**; it never creates the General folder or a project for such a copy (those sessions wait as
`rehome-target-missing` until `t3sm start` or `t3sm organize` creates it). It never pins or unpins a project, never
deletes a project and never changes a T3 Code setting. If T3 Code refuses an organize change the import stands, the
failure is counted and it is not retried in a loop.

A background cycle (the watcher's, and `sync --quiet` as the scheduler runs it; not a manual `sync`, not `--dry-run`)
whose failure was transient runs once more after 5 seconds (`src/ops/syncRetry.ts`), as a whole new cycle: lock,
recovery, then T3 Code. Transient is a sign-in failure that a restart of T3 Code can cause (`unreachable`, `timeout`,
`cli-timeout`, `refused`, `cli-failed`, `bad-response`, `http`), or T3 Code lost during the sign-in before any run
started. T3 Code simply not running keeps its own wait, and the permanent reasons (`cli-missing`, `no-route`,
`rejected`) are never retried. There is no third try. The first failed attempt is logged, so the log shows the failure
and then the healing; a stop request ends the wait and runs no second cycle. A cycle and its retry are recorded as one
cycle in `sync-status.json` (`attemptSyncCycle` returns the outcome and a `commit`; the wrapper commits the rerun, or
the first attempt when there is no rerun, or the rerun looked at nothing or was stopped), so `failures` grows by one and
a healed cycle raises no failure notification. `sync-status.json` keeps `lastTransient` (when, step and reason) once the
second cycle worked, and `lastCause` while failures last; three failed cycles in a row raise `repeated-failures`, naming
the step and reason when known (the notification and `status` word them from the catalogues). `t3sm status` and
`schedule status` show a quiet line for `lastTransient` under 24 hours old.

`t3sm sync --watch` watches the account folders and the other agents' storage, runs a cycle after changes settle
(`sync.watchDebounceMs`) and again once a changed session has been idle 10 minutes, plus every
`schedule.everyMinutes`. It waits while T3 Code is closed and writes a heartbeat to `<state>/sync-status.json`. Every
cycle, one-shot or watched, also records there what needs a person: `needsAttention` (`undecided`, `over-limit`,
`signed-out`, `t3-incompatible`, `repeated-failures` or `update-failed`, with a short detail, the command that fixes it
and `since`, the first time that same reason was seen), `undecided` (sessions waiting per question) and `heldRehome`. A
cycle that planned also records `look` (`src/ops/seen.ts`): when, how many imports still wait, the sessions held after a
failed import, refused after they left T3 Code, deleted there, orphaned or unknown, by harness, id and folder name, and
how many T3 Code threads are unread or could not be read. `t3sm status` takes the pending count, those lists and those
counts from the newer of `look` and the newest plan. After a cycle the watcher also runs the daily update check
(`src/ops/autoUpdate.ts`): a newer patch or minor release is installed by a separate detached
`t3sm update --auto-run --yes` (the update stops the watcher, so it never runs inside it), a major one is only
announced, and a failed or rolled-back update is kept as `updateFailure` (versions only) behind `update-failed`.
`t3sm schedule install` registers `sync --quiet` (or, with `--watch`, the watcher at logon) with Task Scheduler, a
LaunchAgent or a tagged crontab line, as the current user. With `--watch`, Task Scheduler and cron also start it every
15 minutes (a keep-alive: a second watcher finds the single-instance pipe taken and exits 0; launchd uses `KeepAlive`).
The heartbeat names the watcher's version, install stamp (`dist/build.json`'s `builtAt`, or
`checkout:<package.json mtime>` in a checkout) and install root. After every cycle the watcher reads the install's stamp
again; a newer one, once complete (`bin/t3sm.mjs`, and `dist/cli/main.js` for a package) and left alone for 30 s, ends
the loop (`stoppedAt`, `reason: "restart"`) and releases the pipe. On Windows and Linux the watcher then starts a
successor from the new install, detached and hidden; if the successor cannot take the pipe, the keep-alive or the next
logon starts one. On macOS it exits 75 instead, and launchd's `KeepAlive` starts the new install. A keep-alive run that
finds a watcher running exits 0 without output under `--quiet`.

### Watcher lifecycle

1. **Start.** The scheduler (logon trigger, the 15-minute keep-alive, launchd's `KeepAlive`), `t3sm schedule
   install --watch` / `restart`, or a predecessor starts `t3sm sync --watch --quiet`. It takes the single-instance
   endpoint (a named pipe on Windows, a Unix socket elsewhere) or, when another watcher holds it, exits 0. It writes a
   fresh random token to `<state>/watcher.token` (owner-only) and its heartbeat (`pid`, `startedAt`, `version`, `stamp`,
   `installRoot`, `protocol`, the socket) to `sync-status.json`.
2. **Cycles.** After changes settle, after a changed session goes idle, and every `schedule.everyMinutes`. After each
   cycle: the daily history pass and the daily update check (below), then a look at the install's stamp.
3. **Restart into a new install.** A different stamp, once the new install is complete and has been left alone for 30
   s, ends the loop: `stoppedAt`, `reason: "restart"`, pipe released, successor started (`src/ops/successor.ts`), or
   exit 75 on macOS for launchd. `status` and `doctor` flag a watcher still on another version after it had a cycle to
   notice, and a restart with no successor after 20 minutes.
4. **Stop.** A stop request, Ctrl+C or the end of the process: the current cycle finishes, the heartbeat gets
   `stoppedAt`, the token file is removed.

### Stopping the watcher

`stopWatcher` (`src/ops/watcherControl.ts`), used by `schedule install --watch`, `remove`, `restart` and the update
engine:

1. **Ask it.** One line `stop <token>` over the endpoint, with the token from `watcher.token`. The watcher answers `ok`,
   finishes its cycle and exits. t3sm waits up to 30 s for the endpoint to be free.
2. **Only then, a verified pid.** If the request is not answered (a 0.2.1 watcher closes the connection without a reply,
   so it skips the wait) or the endpoint stays busy, t3sm reads the heartbeat's pid and kills it only if the process
   is alive, is not pid 0/1 or t3sm itself, its command line is
   `[conhost] node [flags] <t3sm|t3sm.mjs> sync ... --watch` (`isT3smWatcher`), and it started within 2 s after, or 2
   minutes before, the heartbeat's `startedAt` (the guard against a reused pid). Never by image name or pattern.
3. **Report the truth.** A final probe of the endpoint decides `running`; `schedule remove` exits 1 with the pid when a
   watcher is still running.

### Updates

`src/ops/updater.ts` is the engine; `t3sm update` and the watcher's daily check (`src/ops/autoUpdate.ts`) drive it.

- **Source.** The npm registry (`npm view <name> versions --json`; the default for the package published there: the
  Release workflow builds it with `channel: "npm"` in `dist/build.json`), GitHub
  (`git ls-remote --tags --refs https://github.com/<repo>.git`, `npm view` when git fails; with the registry, t3sm's
  only network calls besides the npm install itself, `t3sm cloud` (the user's `claude`, and `git clone`/`git fetch` for
  a pull) and the optional plugin install through `claude plugin`) or a checkout on this computer
  (`git tag --merged main --list "v*"`, `master` when there is no `main`; a network path is refused). The source is
  remembered in `<state>/update.json` once an install from it went through; `update --from` / `--source npm|github`
  choose it.
- **Which release.** The newest `vX.Y.Z` strictly newer than the installed version: never a downgrade. The daily check
  also leaves out the versions in the `skip` list (versions that were rolled back); a manual `t3sm update` can install
  one on purpose (`update --check` marks it). The daily check (every 24 h, an hour later after a failed lookup) installs
  a patch or minor release when `update.auto` is on; a major one is only announced (`available`, one notification per
  version). It runs the install in a separate hidden `t3sm update --auto-run --yes`, because the update stops the
  watcher.
- **Install.** Under the lock: journal `update` `pending`, write `update.pending.json` (the attempt, with how to
  reinstall the previous version), then `npm install -g <name>@X.Y.Z` (from GitHub:
  `npm install -g --install-links github:<repo>#vX.Y.Z`; from a folder:
  `git clone --depth 1 --branch vX.Y.Z file://<folder>` into a temp folder, then `npm install -g --install-links .` in
  it). npm and git never get `CLAUDE_CONFIG_DIR` and git never prompts.
- **Restart and health check.** Stop the watcher (above), start it again (re-registering the scheduled entry), then wait
  up to 2 minutes for a heartbeat of the new version that started after the restart and has not stopped. None: reinstall
  the previous version, restart it, add the bad version to `skip`, outcome `rolled-back`. No watcher installed: nothing
  to check, `installed`.
- **Record.** Every outcome is journaled (`update`: from, to, source, outcome, error); `update.pending.json` is removed
  after the outcome. A watcher that starts and finds an attempt still pending journals it as interrupted;
  `t3sm status` shows a failed or interrupted update as "needs you" until a later one installs; a rolled-back one (the
  previous version runs again: t3sm recovered by itself) and a recent installed one as "worth knowing".
- **Never by itself:** a git checkout (it says to `git pull`) or the `npx` cache.

## Compatibility with T3 Code nightlies

`src/t3/compat.ts` lists the versions t3sm was tested against. t3sm does not refuse an untested T3 Code version: one not
in the list (same minor or not) prints one warning and proceeds, and `--allow-untested` only hides that warning. The
only version refusal is a server whose orchestration protocol is not 2 (exit 4). Every RPC response is decoded strictly
(`src/t3/decode.ts`): an unknown shape aborts with exit 4 before the first write, which is the real protection. Two
values a newer T3 Code may extend are read leniently, so they never stop an import: a thread's `settledOverride` that
t3sm does not know (organize plans nothing for that thread) and an auto-settle value outside 1..90 (organize neither
offers nor makes a change to that setting). One response never aborts: a thread detail that cannot be decoded leaves
that thread unread (see Sessions started in T3 Code).

## Speed

Since 0.8.0 t3sm starts, scans and runs `doctor` faster. What they write is unchanged. What they print changes in
three places, each described below: a Claude, Codex or Pi folder that cannot be listed now counts as a read error in
`scan` and `stats` (and, for Codex, in `doctor`), where it used to be skipped; doctor's Codex and Pi checks warn when
T3 Code answers but its instances cannot be checked; and the first read of T3 Code's thread details can end its
progress line at "8 of N" where it ended at "5 of N". `npm run bench` (CONTRIBUTING.md) measures the speed on a
synthetic corpus in a temp folder.

**Lazy command loading.** `src/cli/main.ts` imports only `argv.ts`, `i18n/lang.ts`, `ui/caps.ts` and `core/paths.ts`
when it loads. Each command, the help texts and the error panel load by a literal `await import("./commands/<file>.ts")`
only when they are needed; `--version` reads `package.json` and loads 7 modules instead of 175. The specifiers must
stay literal: the build rewrites `.ts` to `.js` in them, and a computed one would break `dist/` silently. A module that
fails to load ends in the normal error panel (home shown as `~`, also inside a `file:///` URL); if the panel itself
cannot load, `main` writes one English line and exits 1. The boundary test's transitive import check
(`test/safety/boundaries.test.ts`) now means something: it keeps dynamic `import()` edges and drops `import type`, so
the watcher, `sync`, automatic updates and following are proved never to reach `tidy` at run time. That check would
also pass without the lazy loading, since those modules only ever imported `Io` as a type.

**The ordered window** (`src/core/ordered.ts`, `inOrder`). It runs up to N tasks at once and hands their results back
in input order. Item j starts only after item j-N has been committed (yielded, and the consumer came back for the
next). So which items have started depends on the commits alone, never on which task finished first. A task does
only its read; every side effect happens in the consumer's loop body, at the commit: a `lastErrors` entry, a
`cache.set`, a memory write, output. Scan saves its discovery cache only after the loop, so a stop in the middle
(Ctrl+C, an early `break`) leaves no cache written and every started read settled. The thread memory is saved every 10
reads from the loop body, and once more in the loop's `finally`, which also runs when a read or the progress line
throws. A concurrent run therefore produces the same sessions, errors, cache and memory files, byte for byte, as a
sequential one. A file handle limit (`EMFILE`,
`ENFILE`) at a commit makes the window start nothing more, let the started tasks settle, retry that item alone and
run the rest one at a time.

**Scan.** Discovery (`scan`, `plan` and `sync`) reads 8 transcripts at a time. `T3SM_SCAN_CONCURRENCY` (a whole number
from 1 to 64, trimmed; anything else is ignored and 8 applies) changes the width and never the result. The stat that
decides whether a file is active still happens inside its task, right before the read (safety invariant 5). Adapters
still run one after another, so the width is a global bound. OpenCode, which reads a private SQLite copy, is
unchanged. A Claude, Codex or Pi folder that cannot be listed (any error but a missing folder) is reported in
`lastErrors` at its place in the order, and `scan` counts it as a read error; a missing folder stays silent.

**Doctor.** `runDoctor` starts its independent check groups together (the journal checks, the local ones, the T3 Code
checks, accounts, the harnesses, the tail) and prints the results in the order a sequential run would. They share one
T3 Code session: one `connect`, one `close`, one `providerInstances` and one `getConfig`, and the session closes only
after the thread list settled, bounded by the close budget. The version probes of the agents' programs run at most 4 at
a time. With `--repair` the groups run one after another, exactly as before: a lock-taking restore and the deletion of
`.tmp` files must not race the reads (safety invariant 3). One visible change: when T3 Code answers but its instance
list fails, or does not arrive within the close budget (3 s), the Codex and Pi checks warn "T3 Code could not list its
instances" or "T3 Code did not list its instances in time"; when no session could be opened, they warn so and point
at the T3 Code CLI and T3 Code session rows. They used to be an ok row saying "T3 Code unreachable". A Codex check
with read errors keeps that note.
Ctrl+C still revokes the session and ends the run within the close budget (3 s).

**Thread details.** The first read of T3 Code's thread details (`heldThreads`) asks for 4 at a time
(`DETAIL_CONCURRENCY`). One loop commits, remembers and saves in batch order. The cap of 100 detail requests per
unattended cycle counts every request made, across sync's plan and its re-check, so it is unchanged. When T3 Code
stops answering, the window stops after 5 consecutive unreachable results and commits the (at most 3) requests already
sent, so the progress line can end at "8 of N" where it ended at "5 of N".

**`tidy`'s planner** computes the journal's held runs only the first time a folder survives the young, active, newest
and plan tests, at most once. On the bench corpus this showed no measurable gain, so none is claimed.

### Measured

`npm run bench` on one machine: Intel Core Ultra 9 275HX, 24 cores, 63 GB RAM, Windows 11, Node 24.11.1; a corpus of
1,900 synthetic transcripts (1,500 Claude, 300 Codex, 100 Pi; 93.4 MB); the median of 5 runs, in milliseconds.
"Before" is commit `8021336`, before these changes; "after" is commit `69b6c2c`, the last speed change measured.
Compare only numbers from one machine.

| What | Before | After |
| --- | ---: | ---: |
| bare Node (`node -e 0`) | 56 | 61 |
| `--version`, checkout (`src/`, types stripped on the fly) | 421 | 117 |
| `--version`, installed (`dist/`) | 254 | 65 |
| `--help`, checkout | 422 | 149 |
| `--help`, installed | 251 | 92 |
| `scan`, cold, 1 read at a time (installed) | 1565 | 1434 |
| `scan`, cold, 8 at a time, the default (installed) | 1508 | 1024 |
| `scan`, warm (installed) | 365 | 192 |
| `status` (installed) | 240 | 220 |
| `status` after `tidy`, 120 MB of journal backups (installed) | 258 | 224 |
| `doctor`, in-process, simulated T3 Code (checkout) | 3157 | 680 |

How to read it:

- **`doctor` is a simulation.** The checks that need T3 Code or start a program are fakes with fixed latencies (probe 20
  ms, connect 400, instance list 40, config 40, thread list 80, close 20, each of 4 version probes 450, schedule query
  350). The row measures how t3sm waits, not a real T3 Code: the figure is not what your `t3sm doctor` will take.
- **Scan numbers are for the synthetic corpus.** "Cold" means t3sm's discovery cache is deleted; the operating
  system's file cache is not dropped, so the files are read warm. Real transcripts differ in size and count. Part of
  the gain is not the window: the same code at 1 read at a time went from 1565 to 1434 ms (less to load), so the
  window's own gain is 1434 to 1024 ms.
- **Start-up is measured installed first.** The target was under 120 ms for `--version` on the path a global install
  runs; it is 65 ms. The checkout (117 ms) pays for stripping types on the fly.
- **`status` and `tidy`.** The `status` gain (about 20 ms) comes from lazy loading. Deferring the held-runs parse in
  `tidy`'s planner (the "after tidy" row) shows no measurable gain: with the eager planner the same tree measured
  203 ms against 225 ms lazy (`status` itself, 181 and 188), within noise.
- **Thread details**, from a throwaway simulation, not the bench: 91 stale threads, each detail answered after 100 ms,
  took 9.94 s one at a time and about 2.5 s at 4. It is not measured against a real T3 Code; that needs the owner's
  machine.

## State folder

```
~/.t3code-session-manager/          (T3SM_HOME)
  config.json                       optional settings (configuration.md)
  journal.jsonl                     every change, append-only (`t3sm journal compact` and `t3sm tidy` fold old runs)
  journal.<run>.bak.jsonl           the journal before a compaction (never deleted by t3sm)
  lock                              one run at a time
  runs/<runId>/plan.json, plan.md   each plan (`t3sm tidy` removes old folders; only the plan's own files live there)
  cache/                            discovery caches (50 MB ceiling), merge verdicts, stripped OpenCode copies
  logs/sync.log                     one line per sync cycle, a t3-reset line before it after a reset (1 MiB, 3 kept)
  sync-status.json                  watcher heartbeat, what needs you, held projects, what the last cycle saw,
                                    the last healed failure
  t3-sessions.json                  the sessions T3 Code's threads have named: ids, times, failed-read and gone marks
  watcher.token                     the running watcher's stop token (owner-only; removed when it stops)
  update.json                       update source, last check, previous version, skipped versions
  update.pending.json               an update in progress, or one that was interrupted
  schedule/                         the Windows task definition, when installed
```
