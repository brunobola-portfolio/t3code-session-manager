# Tidy: what t3sm's own files take and what t3sm tidy removes

## What it means

t3sm keeps a few files of its own in its state folder (`~/.t3code-session-manager`): the journal of every change, one
folder per `t3sm plan` and `t3sm sync` run, a discovery cache, logs and its memory of T3 Code's threads. Most of it
stays small, but the journal and the run folders only grow. `t3sm status` and `t3sm doctor` show what these files take.
When tidying would free a worthwhile amount they say so, and nothing needs you: they are information, never a warning,
and they never change an exit code. A `t3-sessions.json` over 5 MB is the one warning, and only in `t3sm doctor`.

## What t3sm tidy does

`t3sm tidy` shows what it would do and what the state folder takes now, asks, then does up to two steps:

- **Run folders.** It removes the folders under `runs/` older than 30 days, beyond the newest 20. The age comes from
  the folder's name (the run's own date), never from its file time. Each folder goes file by file, never recursively.
  A folder that changes while tidy works is left as it is, or, when some of its files were already removed, left
  where tidy stopped.
- **Journal.** It does what `t3sm journal compact` does with its default 90 days, only when that saves at least 1 MB.
  Every fold keeps a full backup of the journal as it was (`journal.<run>.bak.jsonl`), so a small fold would make the
  state folder larger. t3sm never deletes that backup; delete it yourself when you no longer need it.

A run folder is kept, whatever its age, when:

- a file in it was written in the last 10 minutes (or has a time in the future): a plan made while the clock was set
  back has an old name;
- it is among the 20 newest run folders;
- it is the folder of the newest plan (the one `t3sm apply` reads), or the newest folder that holds a plan;
- the journal still needs its run: a file time not put back yet, or a damaged line that names it;
- it holds anything t3sm did not write, or it is not a real folder (a link).

A OneDrive placeholder (a file that is not downloaded yet) counts as a file t3sm did not write, or as a link; either
way its folder stays. That was not tried on a real placeholder.

`--runs` or `--journal` limits tidy to one step.

## What it does not do

- **The run folders step cannot be undone.** It is not written to the journal, so it does not show in `t3sm runs` and
  `t3sm rollback` cannot bring a folder back. They hold only old plans: plan.md, plan.html and plan.json. Run
  `t3sm plan` again for a new one.
- It never runs by itself. The background sync does not tidy; you run `t3sm tidy`.
- It does not touch `t3-sessions.json`, the cache or the logs. The logs rotate on their own.

## What to do

- `t3sm tidy --dry-run` shows the preview and writes nothing. `t3sm tidy` asks first; off a terminal it needs `--yes`
  and refuses with exit code 2 without it. `--json` prints the plan, and after `--yes` what was done, with English keys.
  Every object has `size`, what the state folder takes. When another run holds the lock it has `locked: true`, the
  sizes (`size` is null when they cannot be measured) and no plan (`runs` and `journal` null). When the state cannot
  be read under the lock (the journal is a folder, access is denied), `error` names the error's class and tidy removes
  nothing. Before it reads the state it puts back any file times an earlier stopped run left pending, so that part may
  already have run.
- Exit codes: 0 when it is done, when there was nothing to do, after `--dry-run`, and when another t3sm run holds the
  lock (it says so and changes nothing); 1 when a folder could not be removed (close what may be using it and run it
  again), when tidy stopped inside a folder that changed while it ran, or when the journal could not be read
  (`t3sm doctor` says why); 2 when it needs `--yes`.
- The state folder is over 100 MB, or `journal.jsonl` is over 20 MB, and `t3sm status` says tidying is worth it: run
  `t3sm tidy --dry-run`, then `t3sm tidy`.
- Old backups of the journal (`journal.<run>.bak.jsonl`) stay until you delete them.

## The discovery cache has a ceiling

The discovery caches in `cache/` are rebuildable, so they have a limit: when they pass 50 MB together, the cache that
is being written drops its entries for the transcripts written longest ago, and keeps at least 8 MB of its own. This is
the one thing t3sm removes by itself, and it loses nothing: those transcripts are read again. While a cache stays over
its limit, every sync cycle reads the dropped transcripts again, so cycles are slower. `t3sm status` says this for 24
hours after the cache dropped entries ("over its 50 MB limit"). The merge verdicts, the follow memory and the OpenCode
copies are never dropped. A normal cache is a few MB, far below the limit.

## A large t3-sessions.json

`t3-sessions.json` is t3sm's memory of which conversations T3 Code's threads named: ids and times, nothing else. It
proves which conversations were deleted in T3 Code, so t3sm does not trim it on its own (it drops entries only when it
sees T3 Code start over). Over 5 MB means something grows unexpectedly. There is nothing to run: keep the file and report
it.
