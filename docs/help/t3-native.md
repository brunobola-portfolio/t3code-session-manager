# Started in T3 Code: conversations t3sm leaves out

## What it means

These conversations were started inside T3 Code. t3sm never imports one as it is. This page is about the ones whose
session file does not name their T3 Code thread; for a file that names a thread you deleted, see
`t3sm help orphaned`.

## How t3sm matches them

T3 Code's list of conversations usually does not name the session behind a conversation started there. So t3sm reads
the details of each Claude conversation in T3 Code that has run (an imported one only if it changed agent): once, and
again after it changes. It keeps only ids and times, plus marks for a failed read and for a conversation T3 Code no
longer lists (no titles, paths or content), in `t3-sessions.json` in its state folder. This needs only the
`orchestration:read` permission t3sm already asks for.

- `t3sm plan`, `sync`, `start`, `recover`, `merge` and `cloud pull` remember what they read. `sync --dry-run`,
  `recover --dry-run`, `recover --deleted`, `cloud pull --dry-run`, `projects` and a `merge` that only lists read what
  is missing and save nothing. `apply --dry-run` reads none: it uses what is remembered. `apply` does
  too, and reads again only before it writes a copy of a conversation whose thread is gone. `doctor` uses what is
  remembered too, and saves nothing; only when a copy t3sm wrote is still unmatched and some thread is unread does it
  read at most 40 details.
- The first time there can be many to read. An unattended `sync` (the background one) reads at most 100 per cycle, so
  it takes several cycles. `t3sm status` says how many are still to read, or could not be read.
- A conversation whose details t3sm cannot understand, or that are too large, is not asked for again until it changes
  or a day has passed. Until then it counts as one that could not be read.

## The three results

- **In T3 Code.** A thread T3 Code still lists names it, now or when t3sm read it before. `plan.md` lists it as
  already in T3 Code. There is nothing to do.
- **Deleted in T3 Code.** t3sm saw a thread name it, every such thread is gone, and every Claude conversation T3 Code
  lists has been read. `sync` and `apply` never copy it, and nothing asks you about it. `t3sm status` names it under
  Worth knowing.
- **Unknown.** t3sm found no thread that names it, so it leaves it out and never copies it by itself. The
  conversation is still in Claude Code. `t3sm status` names it under Worth knowing.

## Why one stays unknown

- Its thread was deleted before t3sm first read it.
- T3 Code gave its thread a new session (`/clear`, or a fresh start after a failed resume) before t3sm first read
  the thread, or between two reads. The earlier session cannot be matched.
- The same happened inside an imported conversation that never changed agent: t3sm does not read those.
- Its thread has not been read yet, or could not be read.
- T3 Code was reinstalled and lost its list, or the session file was copied from another machine.

## When nothing counts as deleted

- While even one Claude conversation that t3sm needs to read is unread, nothing is counted as deleted. One that can
  never be read keeps it that way for as long as T3 Code lists it.
- If T3 Code suddenly lists far fewer conversations than t3sm remembers (more than 20 of them, and more than a
  quarter, go missing at once), t3sm takes this for a reset and counts none of those as deleted. Conversations that
  went missing earlier, a few at a time, are not part of that count and stay deleted. With another T3 Code
  installation it starts its memory afresh.

## What to do

- In T3 Code, or unknown: nothing. You can continue an unknown one in a terminal: `claude --resume <session id>` (the
  id is the file's name).
- Deleted, and you meant it: nothing.
- To see every conversation t3sm counts as deleted, with its title, folder and the command that brings it back:
  `t3sm recover --deleted`. It only lists: it asks nothing, writes nothing and takes no `--dry-run`. While some T3 Code
  conversations are unread it cannot tell which ones were deleted, and says so; `t3sm status` shows how many are
  unread.
- Deleted, and you want it back: `t3sm recover <session id> --dry-run`, then `t3sm recover <session id>`. It comes
  back as a faithful copy with a new id, imported into its project. If a thread t3sm cannot see still holds it, this
  makes a duplicate; while some conversations are unread, `recover` says it cannot be sure. Undo with
  `t3sm rollback --run <id> --archive-threads`.
