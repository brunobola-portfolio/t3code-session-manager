# The watcher: background sync that is not running or late

## What it means

The watcher is the background sync (`t3sm schedule install --watch`): it imports new conversations a few minutes
after they go idle. `t3sm status` says when it is not running, runs an older t3sm, or its cycles stopped.

## Why it happens

- It was stopped, or it ended without a clean stop (the computer slept, the process was ended).
- t3sm was updated and the watcher did not restart into the new version.
- It stops at start-up (`config.json` cannot be used, or, on Linux and macOS, its socket directory is not safe):
  `logs/sync.log` says `startup-error` or `socket-dir-unsafe`.
- Its cycles keep failing (T3 Code incompatible, an account signed out, T3 Code's sign-in refused).

## What to do

- `t3sm schedule restart` stops it safely and starts it again.
- `t3sm schedule status` shows the scheduler entry, the watcher's heartbeat and the last logged cycle.
- Nothing installed yet: `t3sm schedule install --watch`. A watcher you started by hand comes back with
  `t3sm sync --watch`.
- It stops at start-up, or its cycles keep failing: `t3sm doctor` says why, and `logs/sync.log` names where the last
  cycles failed (below).
- "Another t3sm run is in progress": a sync is in the middle of its work; the schedule commands stop the watcher only
  between runs, so try again in a moment.
- On Windows, "Access is denied" from `schtasks.exe /Create`: the task was created from a shell opened as
  Administrator, and your own shell cannot replace it. In a shell opened as Administrator run
  `schtasks /Delete /TN "t3code-session-manager sync" /F`, then in your own shell `t3sm schedule install --watch --yes`.

## What the log and the retry tell you

- A cycle that fails because T3 Code was briefly unreachable, or because its sign-in did not answer, runs once more
  after 5 seconds. The watcher and the scheduled `sync --quiet` do this; a manual `t3sm sync` and `--dry-run` do not.
  Nothing is retried when T3 Code is simply not running (the watcher waits for it), or for a problem a retry cannot fix:
  the `t3` command is missing, T3 Code has no sign-in route, or it refused an input.
- When the second run works, the log shows the failed line and then the cycle that worked. A failed line ends with the cause in words: `step=` (`token`, `ticket` or `revoke`) and
  `reason=` (such as `unreachable`, `timeout`, `refused`, `cli-missing`, `no-route`), and `errno=` for a disk
  problem (such as `ENOSPC`). It never holds a message, a path or a title.
- If the second run works, `t3sm status` says "T3 Code was not reachable at 14:05; the next cycle worked." for 24
  hours. That line is only a note: nothing needs you.
- A cycle and its retry count as one cycle. After three failed cycles in a row, `t3sm status` says the sync keeps
  failing and the notification names the step and the reason in plain words (such as "the ticket request (refused)").
  A cycle whose retry works ends the streak and sends no failure notification.
