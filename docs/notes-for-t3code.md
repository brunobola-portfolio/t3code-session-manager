# Notes for a native history import in T3 Code

What t3sm learned bringing old Claude Code, Codex, Pi and OpenCode sessions into T3 Code, written for the T3 Code
team in case a native "import my history" lands. Every point was measured against T3 Code nightlies on Windows and is
recorded in [docs/architecture.md](architecture.md) and [docs/spikes/](spikes/). Nothing here reads or changes T3
Code's database: t3sm uses only T3 Code's RPC, CLI and HTTP routes.

## What users run into

1. **Only the last 30 days, 100 sessions per call.** `agentSessions.import` takes the transcripts of a project whose
   file time is within 30 days, at most 100 per call, from the list of the last `agentSessions.scan`. Months of
   history stay out. t3sm brings them in by moving file times for one scan and one import, journaled and restored
   ([spike S2](spikes/S2-import.md)). A date range, or "everything for this project", would make that unnecessary.
2. **A project imports every account at once.** The import takes every eligible transcript of the folder, whichever
   Claude account wrote it, so a user cannot import one account's history without the other's. A filter by
   instance would let each thread land under the subscription it ran with.
3. **A session continued in both places splits.** Since 0.1.14, a transcript that grew outside T3 Code grows its thread
   on the next import; on 0.1.10 it did not. Once a turn has also run in T3 Code, the next import skips the session,
   and the turns added outside never reach the thread ([spike S7](spikes/S7-followup-and-backdate.md)). For its own
   copies, t3sm imports a new revision and archives the old thread.
4. **Some folders can never be a project.** Downloads, `Documents/Codex`, T3 Code's own folders and the temp folder
   are refused, so sessions run there cannot be imported at all. t3sm offers a copy under the project the session
   worked in, inferred from its tool calls, or under one General folder.
5. **Recent work is hidden after an import.** Imported threads arrive settled
   ([spike S6](spikes/S6-organize.md)), so last week's conversation is as out of sight as last year's. t3sm unsettles
   the recent ones by a history rule (the last 90 days of each project, with a minimum per project). An option on
   import to leave threads active from the last N days would cover most of it.
6. **Which session is behind a thread.** Thread lists usually do not name the provider session of a thread T3 Code
   started, so a tool has to read each thread's detail to avoid importing a conversation twice. The session id in the
   list entry would make this one call.
7. **Git worktrees already work well.** Since 0.1.11, sessions of a linked worktree import with the main checkout's
   project and keep their branch. t3sm 0.8.4 follows the same rule, so both agree.

## Small things that helped

- File times in the future are skipped by the importer, so a tool can hold files back safely without making them look
  old (Claude Code deletes transcripts by age).
- Re-importing is idempotent, which makes retries safe.

Questions or corrections: open an issue or a discussion in this repository.
