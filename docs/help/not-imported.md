# Not imported: T3 Code did not take a conversation

## What it means

t3sm asked T3 Code to import the conversation, checked twice, and it is not in T3 Code. Nothing was lost: the
session file is where it was, and t3sm put every file time back. The last section covers a related case: a copy
t3sm wrote that T3 Code did not take.

## Why it happens

- The folder recorded in the conversation does not match the project T3 Code opened (a renamed or moved folder).
- The conversation has no message from you that T3 Code can read (only tool output or a summary). A session of bare
  commands with no reply is skipped instead ("nothing to show").
- T3 Code logged an error for it (see its logs in `~/.t3/userdata/logs/`).

## What to do

1. Run `t3sm apply` again: it tries the failed conversations once more.
2. If it fails again, run `t3sm plan` and read `plan.md`: a folder that moved can be mapped with `remap` in
   config.json.
3. `t3sm runs` lists every run and what it imported; the conversation stays retryable.

## Imported before, and now left out

A conversation t3sm imported, that is no longer in T3 Code and that T3 Code then refused to import again, is
left out (`removed-in-t3` in `plan.md`). `t3sm sync` and `t3sm apply` do not try it again. The conversation is
still in its agent.

## A copy t3sm wrote that T3 Code did not take

When t3sm converts a session from another agent, or copies a conversation out of a folder T3 Code refuses, it writes
a Claude transcript of its own and asks T3 Code to import it. If the run stops early, or T3 Code skips the copy, the
file stays on disk and no conversation in T3 Code shows it. The original session is untouched.

`t3sm doctor` checks for this (`refused-copies`) and says, for example:

    T3 Code did not take 4 copies t3sm wrote: ~/.claude/projects/-code-app/<id>.jsonl (run 20261201-101500-a1b2, 2 days ago), ~/.claude/projects/-code-app/<id>.jsonl (run 20261201-101500-a1b2, 2 days ago), ~/.claude/projects/-code-api/<id>.jsonl (run 20261130-091000-c3d4, 3 days ago), ...

`t3sm status` mentions it under Worth knowing, naming each copy by its folder and the session it was made from. It
reads the list from the last `t3sm plan` or sync cycle, so it can lag until the next one; `status --json` has it as
`refusedCopies`.

- **What counts.** A copy t3sm wrote in the last 30 days that T3 Code has no conversation for: a session of another
  agent converted for T3 Code (OpenCode, Antigravity, or a compressed Codex session), a copy of a conversation from a folder T3
  Code refuses, or a copy of a conversation you started in T3 Code and deleted there, brought back after your yes
  (`t3sm help orphaned`). A copy t3sm wrote but never asked T3 Code to import (a run that stopped early) is listed
  too; `t3sm apply` plans it again.
- **What is never listed.** A copy younger than 10 minutes. A copy whose own T3 Code conversation you deleted. One
  whose run was rolled back, or whose file is gone. A cloud pull, a merge, a copy that follows its original, and a
  `t3sm recover` copy.
- **How sure it is.** `doctor` warns when it is sure. When a copy is left to decide, it reads the T3 Code
  conversations that changed since the last sync cycle itself (up to 40, saving nothing). While some are still unread,
  or T3 Code does not give their details, it cannot be sure, and it only gives information: the next sync cycle, or
  `t3sm plan`, reads them. `status` shows one line, never changes
  its level or exit code, and checks the list against the journal each time you run it, so a copy imported or rolled
  back since is dropped. `doctor` looks again every time.

What to do:

1. Run `t3sm apply`: it tries the copy again.
2. If T3 Code refuses it again, `t3sm rollback --run <id> --dry-run` shows everything that run did and what undoing it
   would remove: every copy it wrote, not only the one named, and its other changes too (project defaults, organize
   changes, merges). Run it without `--dry-run` only if you want all of that undone; the originals stay in their
   agents.
3. Or do nothing: t3sm stops looking for a copy 30 days after its run, and `doctor` says how many days are left.
