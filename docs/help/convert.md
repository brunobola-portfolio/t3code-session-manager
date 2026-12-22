# Conversion: sessions t3sm converts before importing

## What it means

T3 Code cannot read some sessions as they are: OpenCode and Antigravity sessions, and Codex sessions that Codex
compressed. t3sm
writes a copy of each as a Claude conversation next to the account's other ones, then T3 Code imports that copy. Your
original files are never changed.

## Why a conversion fails

- The agent's storage changed and this t3sm cannot read it: update t3sm (`t3sm update`).
- The session could not be read (a locked or damaged file): try again later; `t3sm scan` counts read errors.
- The copy could not be written (disk full, no permission), or a file with the same name is already there: free some
  space, or move that file away.
- The destination folder cannot be used (a temporary or system folder): pick one in `t3sm start`.

## Antigravity conversations that are not listed

- Conversations from before agy 1.0.4 (June 2026) are kept only in an encrypted `.pb` file. Nobody outside Google can
  read them, so t3sm counts them and leaves them out (`t3sm scan` shows the count).
- A conversation with no folder (no workspace in Antigravity, or its index is missing) goes where your home-folder
  sessions go: the General folder, or nowhere if you chose to skip those.

## What to do

Run `t3sm apply` again once the cause is fixed. `t3sm rollback --run <id> --dry-run` shows the copies a run wrote;
a rollback deletes them unless you edited them.

To convert a conversation again after a rollback, archive its old thread too (`t3sm rollback --run <id>
--archive-threads`), then run `t3sm recover <conversation id>`. It comes back as a new conversation. T3 Code keeps the
old thread and never imports into it again, so `plan` and `sync` leave the conversation out until you ask.
