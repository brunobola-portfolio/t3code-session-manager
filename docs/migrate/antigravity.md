# From Antigravity

[Português](antigravity.pt.md) · Status: 🟡 verified with fixtures ([harnesses.md](../harnesses.md#antigravity-convert-mode))

T3 Code runs Antigravity as a provider but cannot import its history, so t3sm **converts** each Antigravity
conversation into a Claude Code session and T3 Code imports that. A converted conversation continues in Claude (in
T3 Code, or with `claude --resume <id>`), not in Antigravity. `t3sm` is the command you install once
([install.md](../install.md)); `t3sm update` keeps it current.

## What gets imported

- Every conversation of the Antigravity desktop app (`~/.gemini/antigravity`), the `agy` CLI
  (`~/.gemini/antigravity-cli`) and the IDE (`~/.gemini/antigravity-ide`) that has a transcript and a folder.
  `GEMINI_HOME` moves `~/.gemini`; `ANTIGRAVITY_DATA_DIR` adds folders (comma-separated).
- Your requests, the answers, and each tool call with its result, one line each:
  `[tool <name>] <input> → <output>` (clipped to 500 characters). Pictures you attached become
  `[attachment: <name>]`.
- Each conversation goes to the project of its folder, in that project's account (the project-account rules in
  [accounts.md](../accounts.md)), titled as in Antigravity.

## What does not

- **Conversations from before agy 1.0.4 (June 2026).** Antigravity kept them only in an encrypted `.pb` file that
  nobody outside Google can read. t3sm counts them (`t3sm scan` shows how many) and leaves them out.
- The model's reasoning, status lines, and the context Antigravity adds to each request.
- Sub-agent conversations, and conversations updated in the last 10 minutes (next run).
- A conversation without a workspace goes where your home-folder sessions go: the General folder (`~/T3 General`),
  or nowhere if you chose to skip those.
- T3 Code's own Antigravity threads: they are already in T3 Code.
- Antigravity's folders are never written. Its index (`conversation_summaries.db`) is read from a private copy that is
  deleted at once.

## Commands

```bash
t3sm scan          # Antigravity's conversations, and the count of encrypted ones
t3sm plan          # the summary counts them under "Convert, then import"
t3sm apply --dry-run   # what apply would do; writes nothing
t3sm apply
```

## Verify

In T3 Code the conversations are Claude threads in their projects. In a terminal, from the project folder,
`claude --resume` lists them too.

## Undo

`t3sm rollback --run <id>` deletes the converted files that are unchanged since (one you continued is kept and
listed) and lists the imported threads. Antigravity's own data was never touched.
