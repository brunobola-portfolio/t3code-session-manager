# Troubleshooting

t3sm explains its own messages, in English or European Portuguese: every screen that shows a problem names the
`t3sm help <topic>` that explains it, and `t3sm help` lists the topics. They ship with t3sm (`docs/help/` in the
repository, `dist/help/` in the installed package), so they always match the installed version. This page is the
index of those topics, then a reference for `t3sm doctor`'s checks, the common messages and the exit codes.

Start with `t3sm doctor`. It prints one row per check, then every warning and failure in full with what to do (and
any information, which needs nothing from you), and exits 1 when a check fails. `t3sm doctor --json` gives the same as JSON for an issue report (always English; emails are
masked and your home folder is shown as `~`, but read it before you paste it).

## Help topics

| Topic | What it explains | English | Portuguese |
| :-- | :-- | :-- | :-- |
| `not-imported` | T3 Code did not take a conversation; what to try | [not-imported.md](help/not-imported.md) | [not-imported.pt.md](help/not-imported.pt.md) |
| `cwd-unreadable` | T3 Code cannot see the folder a conversation ran in | [cwd-unreadable.md](help/cwd-unreadable.md) | [cwd-unreadable.pt.md](help/cwd-unreadable.pt.md) |
| `instance-unavailable` | The conversation's account (or agent) is off in T3 Code | [instance-unavailable.md](help/instance-unavailable.md) | [instance-unavailable.pt.md](help/instance-unavailable.pt.md) |
| `project-mismatch` | T3 Code filed a conversation under another project | [project-mismatch.md](help/project-mismatch.md) | [project-mismatch.pt.md](help/project-mismatch.pt.md) |
| `convert` | OpenCode and compressed Codex sessions, and why a conversion fails | [convert.md](help/convert.md) | [convert.pt.md](help/convert.pt.md) |
| `held` | A project waits while one of its conversations is in use | [held.md](help/held.md) | [held.pt.md](help/held.pt.md) |
| `decisions` | Conversations that wait for your answer in `t3sm start` | [decisions.md](help/decisions.md) | [decisions.pt.md](help/decisions.pt.md) |
| `orphaned` | Conversations you deleted in T3 Code: copied back after your yes, or left out | [orphaned.md](help/orphaned.md) | [orphaned.pt.md](help/orphaned.pt.md) |
| `t3-native` | Conversations started in T3 Code that t3sm leaves out: deleted there, or matched to no thread | [t3-native.md](help/t3-native.md) | [t3-native.pt.md](help/t3-native.pt.md) |
| `history` | Which conversations stay shown in each project, and how to change it | [history.md](help/history.md) | [history.pt.md](help/history.pt.md) |
| `watcher` | The background sync that is not running or late | [watcher.md](help/watcher.md) | [watcher.pt.md](help/watcher.pt.md) |
| `updates` | How t3sm updates itself, and when an update fails | [updates.md](help/updates.md) | [updates.pt.md](help/updates.pt.md) |
| `ai-titles` | Titles T3 Code writes with its own model for conversations whose title stays technical (`organize --ai-titles`) | [ai-titles.md](help/ai-titles.md) | [ai-titles.pt.md](help/ai-titles.pt.md) |
| `cloud` | Sessions from claude.ai/code and the Claude app: listing and pulling them with `t3sm cloud` | [cloud.md](help/cloud.md) | [cloud.pt.md](help/cloud.pt.md) |
| `tidy` | What t3sm's own files take, and what `t3sm tidy` removes (run folders, the journal) | [tidy.md](help/tidy.md) | [tidy.pt.md](help/tidy.pt.md) |
| `errors` | When a command stops: the common errors and their exit codes | [errors.md](help/errors.md) | [errors.pt.md](help/errors.pt.md) |

A new topic is a pair of files in `docs/help/` (English, and the `.pt.md` twin) plus its name in `HELP_TOPICS`
(`src/cli/helpTopics.ts`); `test/cli/help.test.ts` checks that every topic a screen can name exists in both languages
and that every command a topic shows exists.

## Doctor checks

Each entry: what you see, why, what to do.

### This machine

**`node-version`** fail: Node is older than 22.18. Install Node 22.18 or newer (`node --version`).

**`state-dir`** fail: the state folder (`~/.t3code-session-manager`, or `T3SM_HOME`) is not writable. Fix its
permissions, or set `T3SM_HOME` to a writable folder.

**`config`** fail: `config.json` is not valid JSON, or a field is wrong; the message names the field. Fix it with
[configuration.md](configuration.md), or delete the file and run `t3sm accounts --init`. `ok` with "no config.json
yet" is normal: commands use the discovered accounts.

**`lock`** warn: another t3sm run has held the lock for a long time, or it is held from another machine (shared state
folder). A lock left by a process that no longer exists, or by a run from before the machine's last restart, is taken
over by the next run on its own (`ok`). If no t3sm command is running, delete the lock file the fix names; never
delete it while a t3sm run is working.

**`pending-mtimes`** warn: a run was interrupted (crash, power cut, killed process) while transcript file times were
moved. Any t3sm command that writes restores them first, or run `t3sm doctor --repair`. Until then a parked
transcript has a time in the future, so `claude --continue` may pick that session as the newest; nothing is deleted.
"edited since (left alone)" means you changed the file after t3sm moved its time, so t3sm keeps your version.
`--repair` takes the lock and puts back the file times the journal says are still moved. It also deletes old temporary
files (`tmp-leftovers`, below); those are the only two writes `doctor` makes, and it asks nothing.

**`journal-damaged-lines`** info: N lines of `journal.jsonl` cannot be read and are skipped (a line that is not JSON,
one of the wrong shape, or a line cut short when a run was killed while writing it). A cut line stays in the file once
the next entry is written, so the count does not go away; it is harmless and nothing needs you. `info` is not a
warning: it never changes doctor's result, and `--json` shows it as `"status": "info"`. `rollback` prints a one-line
notice when it skips such a line, since part of the run it undoes may then be unknown; `runs` says nothing. Keep
`journal.jsonl` as it is: do not edit or delete it, and keep any `journal.<run>.bak.jsonl`. `t3sm journal compact`
and `t3sm tidy` keep the damaged lines. Read-only: `--repair` changes nothing here.

**`future-mtimes`** warn: transcripts have a file time more than 10 minutes in the future that no interrupted t3sm run
explains (a parked file whose journal entry was lost, or a clock that was wrong when the file was written). T3 Code
skips them, and `claude --continue` may pick them first. t3sm cannot know their real time, so it only lists them; set
each file's modification time back (to its last activity, or to now) when nothing is writing it. `apply` and `sync`
print the count once per run. The check only reads file times (no transcript is opened); warn "could not finish
checking file times in 45 s (N files checked, none in the future so far)" means a very large home ran out of time:
run `doctor` again.

**`claude-env`** warn: this shell sets `CLAUDE_CONFIG_DIR`. Running t3sm from it is fine, but T3 Code started from it
would read that folder as its default account. Start T3 Code from the Start menu or your desktop launcher.

**`tmp-leftovers`** warn: temporary files (`<name>.<pid>.<12 hex>.tmp`) older than 10 minutes in t3sm's own state folder,
its `runs/`, `cache/` and `logs/` folders, or a run's folder in `runs/` (where `plan` writes the plan), never deeper and
never through a link. An interrupted write (a killed process, a power cut) leaves one; the write
had not yet replaced anything, so nothing in the file is needed. `t3sm doctor --repair` deletes exactly those files.
Nothing in an agent's folder or in T3 Code is ever looked at.

**`state-size`** ok, or info: what t3sm's own files take, by part (journal, journal backups, run folders, cache, logs, T3 Code
thread memory, other) and in total. It is information when the state folder is over 100 MB or `journal.jsonl` over 20 MB
**and** `t3sm tidy` would free at least 1 MB; then it says how much of old run folders and of the journal, and the fix
is `t3sm tidy --dry-run`. Never a warning: it does not change doctor's exit code. Read-only. See `t3sm help tidy`.

**`t3-sessions-size`** ok, or warn above 5 MB: `t3-sessions.json` is t3sm's memory of which conversations T3 Code's
threads named (ids and times). t3sm does not trim it on its own, because it proves which conversations were deleted, so a
size above 5 MB means something grows unexpectedly. There is nothing to run; keep the file and report it.

### T3 Code

**`t3-runtime`** fail: there is no usable `~/.t3/userdata/server-runtime.json`. T3 Code never ran as this user, or
not with its server. Open T3 Code once.

**`t3-reachable`** fail: the runtime file exists but nothing answers at that address. Open T3 Code (the file is left
behind when it quits). Commands that need T3 Code exit 3.

**`t3-version`** warn: this T3 Code build is not one t3sm was tested against. Nothing is blocked: commands print
one warning and proceed, every change is journaled and `t3sm rollback` undoes it, and responses are still checked
strictly (an unexpected shape stops before any write, exit 4). Pass `--allow-untested` to hide the warning.

**`t3-cli`** fail: T3 Code's `t3` command is not in `~/.t3/bin` or on `PATH`. Reinstall T3 Code, or add `~/.t3/bin`
to `PATH`. t3sm uses it only to get a short-lived session token.

**`t3-token`** fail: t3sm could not get a read-only session from T3 Code. Usually T3 Code is still starting or was
just updated: wait a minute and run `doctor` again. If it persists, run `t3 auth session issue --token-only` yourself
to see T3 Code's error. `doctor` revokes its session before it exits.

**`instances`** fail: two T3 Code instances read the same account folder. Keep one per folder: remove the extra
instance in T3 Code's settings (Providers). warn "no T3 instance for …": an account has no instance yet; run
`t3sm accounts --apply`, or let `t3sm apply` create it.

**`instance-home-drift`** fail: T3 Code's default instance (`claudeAgent`) reads another folder than `~/.claude`
(the account whose home is `~/.claude` in `config.json`, whatever its id), because T3 Code was started from a shell
with `CLAUDE_CONFIG_DIR` set. `plan`, `apply` and `sync` refuse to run (exit 2) rather than import into the wrong
account. Without a `~/.claude` account in `config.json` they refuse too when the default instance, not set in T3
Code's settings, reads another configured account's folder (it would stand in for that account). Close T3 Code and open it from the Start menu or your launcher. "configured to read …": the folder is set
in T3 Code's settings, so a restart does not change it; change it in T3 Code settings (Providers), or run
`t3sm accounts --apply` (it sets `~/.claude` back, journaled; `t3sm rollback --instances` undoes it).

**`instance-unpinned`** warn: T3 Code's default instance (`claudeAgent`) has no folder set in T3 Code's settings, so a
T3 Code started from a shell with `CLAUDE_CONFIG_DIR` would read another account. Run `t3sm accounts --apply`; the
next `t3sm apply` also pins it to `~/.claude` (shown in its confirmation). `sync` never changes it.

**`instance-accounts`** warn: two instances are signed in to the same email (one subscription for both), or an
instance is signed out or unavailable. Sign the folder in to the right account: run `claude` with
`CLAUDE_CONFIG_DIR` set to that folder and use `/login`, or sign in from T3 Code.

**`refused-copies`** warn: T3 Code did not take copies t3sm wrote in the last 30 days (conversions of another agent's
session, copies from a folder T3 Code refuses, and copies of conversations started in T3 Code and deleted there,
brought back after your yes); the file is on disk and no T3 Code conversation shows it. `info` instead of warn while
some T3 Code conversations are unread: t3sm cannot be sure until the next sync cycle or `t3sm plan` reads them.
Skipped when T3 Code's instance list could not be read. Run `t3sm apply` to try again. If T3 Code refuses again,
`t3sm rollback --run <id> --dry-run` shows everything that run did and what undoing it would remove: every copy it
wrote, not only the one named, and its other changes too. Copies younger than 10 minutes, copies whose own T3 Code
conversation you deleted, rolled back runs, missing files and cloud, merge, follow and `recover` copies are never
listed.
`t3sm help not-imported` says more. Needs a running T3 Code (skipped without one).

### Accounts on disk

**`accounts-undiscovered`** warn: an account folder was found (by folder name, shell alias, VS Code pin, the
current shell or a T3 instance) but is not in `config.json`. Add it, or rewrite the file with
`t3sm accounts --init --force`. Its sessions are not planned until then.

**`backups-present`** warn: backup folders (`.bak`, `.bak-YYYYMMDD-HHMMSS`) inside `projects/`. T3 Code reads them as
projects, so they can show up as duplicates. `t3sm quarantine --dry-run`, then `t3sm quarantine` (reversible).

**`quarantine-orphans`** warn: something sits in `session-manager-quarantine/` that the journal does not know (moved
by hand, or the journal was deleted). `rollback` cannot move it back; check it by hand.

### Agents

**`harness:claude`, `harness:codex`, `harness:pi`, `harness:opencode`**:

- "sessions found but T3 Code has no codex (or pi) instance": those sessions are skipped. Enable Codex or Pi in T3
  Code's settings (Providers), then `t3sm plan` again.
- "storage format changed: …": the agent's storage no longer has what the adapter reads (a newer or older version).
  Nothing of it is converted; check for a t3sm update and [harnesses.md](harnesses.md) for the tested version.
- "present but unreadable: …": the storage exists but could not be read (permissions, a locked file). Try again with
  the agent closed.
- "codex-cli … · N importable natively, M convertible (compressed), K skipped", sometimes followed by ", E read
  errors" and "; I already in T3 Code": Codex CLI 0.167 and later compress older sessions (`.jsonl.zst`), which
  T3 Code cannot read; t3sm converts them into Claude threads (the M). The K skipped are duplicate files of one
  session, sub-agents, sessions with no id or folder, files over 512 MiB decompressed, or every compressed one when
  `codex.convertCompressed` is `false`. Read errors (a warning) are a file t3sm cannot read or understand, or a
  folder it is not allowed to open: check the permissions of Codex's session folders; `t3sm scan` counts them too (it
  does not list them). "Already in T3 Code" (when T3 Code is reachable) counts a session under either form, Codex
  thread or converted Claude thread. Without an enabled Codex instance in T3 Code the line also says the N native
  sessions will be skipped (converted ones do not need it). See [harnesses.md](harnesses.md#codex-cli-native).

### Background sync

**`schedule`** warn "its command points at … which no longer exists": the scheduled task runs a t3sm that has moved
or was removed (common after an `npx` cache cleanup). Install the `t3sm` command
(`npm install -g t3code-session-manager`) and run `t3sm schedule install` again.

**`sync-watcher`** warn: the watcher's process is gone without a clean stop, it stopped reporting, it still runs
another t3sm version than the one installed (after it had a cycle to notice), or it stopped to restart into a new
install and no new watcher followed within 20 minutes. `t3sm schedule restart` stops it safely (its own endpoint, then
a verified process id, never by name) and starts it again; with nothing installed, `t3sm schedule install --watch`.
`t3sm help watcher` explains it.

**Updates.** `t3sm status` says it needs you when an update did not go through: "Updating t3sm from X to Y failed; X is
still installed" or "The update of t3sm from X to Y was interrupted". An update that was rolled back (no healthy
heartbeat of Y within 2 minutes, so X was reinstalled and runs again) is only worth knowing: "t3sm Y was rolled back; X
is running (the automatic check skips Y)". `t3sm update` can still install Y on purpose. `t3sm update --check` shows the installed and newest versions, the last check, and how to go back
after an interrupted update; `t3sm help updates` explains each case. Offline, the daily check just tries again later.

**`merge-pending`** warn: sessions were continued in a terminal after t3sm imported them, and T3 Code does not show
that work. `t3sm merge` lists them; `t3sm merge --all` brings them in (reversible with `t3sm rollback`).

A check that takes too long (10 s each; 45 s for `future-mtimes`, 30 s for the agent listing) or cannot run is a `warn`
("did not finish within … s"), not a problem to fix: run `doctor` again. Only the checks that block t3sm (`node-version`,
`state-dir`, `config`, the T3 Code checks and `instance-home-drift`) report it as `fail`.

## Common messages

| Message | What to do |
| :-- | :-- |
| `T3 Code is not running. Open it from the Start menu and try again.` (exit 3) | Open T3 Code, wait until its window is up, run the command again |
| `Warning: T3 Code … has not been tested with t3sm (tested: …). t3sm goes ahead, …` (in Portuguese: `Aviso: o T3 Code … não foi testado com o t3sm …`) | Only a warning, the command continues. Update t3sm when a release lists your version, or pass `--allow-untested` to hide it |
| `T3 Code … speaks orchestration protocol N; t3sm needs protocol 2.` (exit 4) | This T3 Code is incompatible; update t3sm |
| `Plan is stale; run t3sm plan again.` (exit 2) | The plan is older than 24 hours; plan again |
| `T3 Code changed from X to Y since the plan. Plan is stale; …` (exit 2) | T3 Code was updated after the plan; plan again |
| `Refusing to roll back without naming the run: pass --run <id> with --yes` (exit 2) | `t3sm runs` lists the runs; pass the one you mean, so a scheduled `sync` is never undone by mistake |
| `The system clock jumped during an import (sleep or a time change)` | The machine slept or its clock changed mid-wave. That wave stopped (file times restored) and its sessions wait for the next run (`clock-jump`). Keep the machine awake |
| `Warning: N transcripts have a file time more than 10 minutes in the future …` | See `future-mtimes` above |
| `Warning: <project>: its sessions and the copies parked while it imports cost … MiB` | That project's transcripts are large where T3 Code looks for their folder; it imports alone, and a session T3 Code could not read in the budget fails as `not-imported` and is retried |
| `Lost contact with T3 Code (…)` (exit 3) | T3 Code closed or stopped answering mid-run. File times are restored; open T3 Code and run the command again |
| `T3 Code did not take N copies t3sm wrote: …` (`doctor`, warn), or the same line under Worth knowing in `status` (no effect on its exit code) | A conversion or a copy t3sm wrote is on disk, but T3 Code has no conversation for it. Run `t3sm apply` to try again; `t3sm rollback --run <id> --dry-run` shows everything that run did and what undoing it would remove. `t3sm help not-imported` says more. `N copies … may not be in T3 Code` is only information: some T3 Code conversations are unread |
| `Another t3sm run is in progress.` (exit 0) | Wait for it (a scheduled `sync`, for example); `t3sm schedule status` shows the last cycle |
| A writing command exits 2 without asking | It ran without a terminal (a script, an agent). Run it in a terminal to answer the prompt, or add `--yes` once you have read the plan |
| `this filesystem cannot hard-link (…); not moved` | `dedupe`, `quarantine` and conversions need hard links. Move the state folder or the account folder off exFAT/FAT32 or a network share without them |
| `N sessions pending; run t3sm apply once to import them.` from `sync` | More than `sync.maxUnattendedImports` (200) sessions wait. Do the big import by hand: `t3sm plan`, read it, `t3sm apply` |
| `waiting: <project> — '<conversation>' written N min ago; retried after 10 min idle` | That conversation of the project was written in the last 10 minutes, so its sessions wait (the project itself is already in T3 Code, empty). Close it or wait, then run again; `sync` retries on its own |
| `Held (in use)` (a dry run) or `Held` (after a run), with a count of projects and conversations | A conversation of that project is in use, or one of its files stayed locked. `t3sm help held` explains it. Close it or wait, then run again |
| `deferred N (in use, changed or could not be read now; next cycle)` from `sync`, `Next run N (…)` from `apply` | Those sessions changed since the plan, are in use, or a file could not be read then: another program held it (antivirus, OneDrive: `file-busy`), or reading a session to convert it was refused (`EBUSY`, `EPERM`, `EACCES`). The next run retries them. If one stays deferred run after run, check that you can open its file |
| `Interrupted: file times restored, no further waves started.` (exit 130) | Run `t3sm apply` again to continue |
| `Could not verify imports with T3 Code; stopped.` (exit 5) | T3 Code stopped answering after a wave. Run `t3sm plan` and `t3sm apply` again |

## Sessions that failed to import (exit 5)

`apply` and `sync` list each conversation that could not be imported: its project and title, why and what to do, then
the `t3sm help` topics that explain the reasons (`not-imported`, `cwd-unreadable`, `instance-unavailable`,
`project-mismatch`, `convert`; see the table above). The next run retries them once they change.

Skipped sessions (`plan.md`, "Skipped by reason") are not failures: each reason is explained there. Two warnings in
`plan.md` are worth reading: sessions **already in T3 Code under another account** are never imported a second time
(archive that thread in T3 Code and plan again if its account is wrong), and sessions **whose file name differs from
the session id inside** are imported under the id inside, as T3 Code does.

## A large state folder, or a large journal.jsonl

`t3sm status` and `t3sm doctor` show what t3sm's own files take (`state-size`, below) and say when `t3sm tidy` would free
space. `t3sm tidy --dry-run` previews it and `t3sm tidy` asks first: it removes run folders older than 30 days beyond the
newest 20 (they hold only old plans; this step is not in `t3sm runs` and `t3sm rollback` cannot undo it) and does the
journal fold below when that saves at least 1 MB. Nothing tidies by itself. See `t3sm help tidy`. The discovery cache
stops at 50 MB on its own; `t3sm status` says when it dropped entries, and the next cycles read those transcripts again.

t3sm writes every change into `journal.jsonl` in its state folder before it makes it, and never removes a line by
itself, so the file grows with each import. Most of it is the list of transcript file times each run moved and put
back. `t3sm journal compact --dry-run` shows how much would go; `t3sm journal compact` drops those entries for runs
that ended more than 90 days ago (`--older-than <days>` to choose) and keeps everything else as it was:
`t3sm runs`, `t3sm rollback`, `t3sm organize --undo`, `t3sm status` and the recovery of an interrupted run see the
same history afterwards. A run with a file time not put back yet, an import without an outcome, a run without an end
and the newest run are left alone. It takes the lock and asks first.

The journal as it was is saved next to it as `journal.<run>.bak.jsonl`; t3sm never deletes that file, so delete it
yourself once you no longer need it. To go back, put it in place of `journal.jsonl` while no t3sm runs (stop the
watcher with `t3sm schedule remove` first if it runs). A compaction cannot be rolled back with `t3sm rollback`.

| Message | What to do |
| :-- | :-- |
| `journal.jsonl changed while it was being compacted; nothing was replaced` | Something wrote to the journal without the lock (an old t3sm, a manual edit). Nothing was lost; run it again |
| `Cannot roll back a journal compaction` (exit 2) | It changed only `journal.jsonl`; use the backup as above if you really need the old file |

An older t3sm reads a compacted journal like any other: it holds only entries every version knows, plus one
`journal-compacted` entry that it ignores. It would list the compaction in `t3sm runs` and, asked to roll it back,
find nothing to undo.

## A full disk, or a damaged file in the state folder

t3sm's own files are written whole or not at all: a write goes to a temporary file first, so a full disk or a killed
process leaves the old file as it was. What each damaged file does:

| File | What t3sm does |
| :-- | :-- |
| `journal.jsonl` | Cannot be written during an import or a conversion (a full disk, a read-only folder): the command stops with "t3sm could not write its journal" before that step moves a file time. Other writes can still end in a plainer error; free space and run it again. A line that cannot be read is skipped, `rollback` says so, and `doctor` counts it as information (`journal-damaged-lines`) |
| `config.json` | Not valid: the command exits 2 and says what is wrong; t3sm leaves the file as it is, so fix it by hand |
| `t3-sessions.json` | Over 5 MB: `doctor` warns (`t3-sessions-size`); t3sm does not trim it on its own; not valid: read as an empty memory, so the T3 Code conversations are read again. `plan` and `sync` then save a new file over it, with no message (it holds only ids and times); `sync --dry-run` leaves it |
| `cache/*` | Not valid: the transcripts are scanned again and the cache is rewritten. Over 50 MB together: the discovery cache drops its oldest entries and those transcripts are read again |
| `sync-status.json`, `update.json`, `update.pending.json` | `t3sm status` reads past a damaged one and invents nothing from it |
| `lock` | Left by a run that died, or by one from before the machine's last restart: the next run takes it over. One that cannot be read is held for an hour, then taken over |
| `*.tmp` files | Left by a write cut short: `doctor` lists the old ones (`tmp-leftovers`) and `doctor --repair` deletes them |

A conversion whose source file another program holds (an antivirus, a OneDrive placeholder that cannot be read now)
waits for the next run instead of failing.

## Exit codes

`0` done, nothing to do, declined, or another run holds the lock; `1` unexpected error, a failed doctor check, an update
that failed or was rolled back, or `schedule install --watch`, `restart` or `remove` that could not stop the running
watcher;
`2` usage or config error, a writing command without `--yes` on a non-terminal, a plan refused as stale, or T3 Code's
default instance reading another account folder (`instance-home-drift`); `3` T3 Code not running, or lost mid-run; `4`
T3 Code speaking another protocol, or an unexpected response; `5` finished with per-session failures; `10` (`t3sm status` only) something needs you, not an error; `130` interrupted.

## Still stuck

Open an issue with the output of `t3sm status --json` and `t3sm doctor --json` (checked for anything private), the
command you ran and its output, and, for the background sync, the last lines of `~/.t3code-session-manager/logs/sync.log`
(counts, run ids and, for a failed cycle, a step, a reason or an error code such as `ENOSPC`; never a message, path or title).
Never paste conversation content. Security problems: [SECURITY.md](../SECURITY.md).
