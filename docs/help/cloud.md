# Cloud sessions: claude.ai/code and the Claude app on this PC

## What it is

Sessions you start on claude.ai/code or in the Claude app run in Anthropic's cloud, so neither T3 Code nor a
terminal sees them. `t3sm cloud` lists them, and `t3sm cloud pull` brings one here as a normal local session:

- the code is checked out on the session's branch, in its own worktree (your working trees are never changed);
- the conversation is written for the right Claude account and can be continued with `claude --resume`;
- it is imported into T3 Code, under the project of its repository.

Only your own `claude` talks to the cloud, with your own sign-in. t3sm never sees a token, and no model is asked
anything: listing and pulling cost no tokens.

## How to use it

- `t3sm cloud` lists the sessions of every account, with where each one stands: cloud only, on this PC, newer
  in the cloud, continued here, or continued on both sides.
- `t3sm start` has the same in its cloud step: it lists, you pick, and one yes pulls them.
- `t3sm cloud pull <id>` shows what it will do and asks once. `--dry-run` only shows it. `--all` takes every session
  that is not here yet or has new turns in the cloud (newer there, or continued on both sides).
- The first pull asks for a base folder for the repositories (`<folder>/<owner>/<repository>`), only in a terminal,
  and saves it in config.json as `cloud.baseDir` when config.json already exists. Outside a terminal (a script, an
  agent), pass `--base <folder>`, also with `--dry-run`. `--base <folder>` also uses another folder for a single run.

## When something goes wrong

- **Claude Code could not list the sessions:** run `claude`, then `/login`, and update Claude Code. These requests
  are internal to Claude Code and may change between versions.
- **git failed:** the output is shown. Check that you can clone the repository yourself (`git clone <url>`), then try
  again. A branch that is gone from the remote falls back to the main checkout, with a note.
- **A session waits:** one active in the cloud in the last 10 minutes is brought over on the next pull.
- **Continued here and in the cloud:** the pull joins both sides into one thread, with a note for Claude between
  your turns and the cloud's. If a join could lose a turn (a tool call left open, a history with two branches, no
  common point after a compaction), the cloud copy comes as its own thread, "<title> (cloud)", and yours stays.
- **The code did not move:** it moves only in a checkout t3sm made, on the session's branch, with nothing uncommitted
  or untracked and no commit of yours the cloud lacks. Otherwise the screen says how many commits each side has; join
  them yourself (`git merge origin/<branch>`).
- **An archived thread:** `--all` leaves it out. Name the session to pull it; the new thread stays archived.
- **On this PC but not in T3 Code:** the screen says why. `t3sm sync` imports it once that is solved.
- **A compacted session:** the turns before its last compaction are not available from the cloud.

## Undo

`t3sm rollback --run <run> --archive-threads` removes the pulled sessions and archives their threads. Clones and
worktrees stay: delete them yourself if you no longer need the code. A branch the pull fast-forwarded stays where
it is; the screen of `t3sm rollback` says so.
