# Errors: when a t3sm command stops

## What it means

The command stopped and says what happened. Every change made so far was journaled first and can be undone with
`t3sm rollback --run <id>`. A command that stops on an error puts back the file times it moved. One that is killed
(a crash, a power cut), or that could not put them back, leaves them moved: the next t3sm command that writes puts
them back first, and `t3sm doctor` lists them as `pending-mtimes` until then.

## The common ones

- T3 Code is not running (exit 3): open it from the Start menu or your launcher, then run the command again.
- Lost contact with T3 Code (exit 3): it closed or stopped answering; open it and run the command again.
- T3 Code answered in a way t3sm does not know (exit 4): nothing was changed; update t3sm with `t3sm update`.
- A usage or configuration problem (exit 2): do what the message says. A command that writes needs `--yes` when it
  does not run in a terminal. Four take no `--yes` and write as soon as they run: `t3sm sync`, `t3sm doctor --repair`,
  `t3sm projects unset` and `t3sm update --auto on|off`.
- t3sm could not write its journal (exit 1): during an import or a conversion, the disk was full or the state folder
  could not be written. t3sm stops before that step moves a file time, and the message says the error code (such as
  `ENOSPC`). Free space or fix the permissions, then run the command again. If a file time is still moved, the next
  command puts it back.
- t3sm could not write to its state folder (exit 1): the disk was full or the folder could not be written when
  `t3sm apply` started or `t3sm plan` saved the plan. `t3sm apply` stops before it reads the plan and changes nothing.
  After `t3sm plan`, no new plan was saved (a `plan.md` may stay alone in its run folder): `t3sm apply` ignores it and
  still uses the previous plan. Free space or fix the permissions, then run the command again.
- Another t3sm run is in progress (exit 0): wait for it; `t3sm status` shows what runs.

## What to do

Run `t3sm doctor`: it checks everything t3sm needs and says what to fix. For an issue report, add the output of
`t3sm doctor --json` (emails are masked and your home folder is shown as ~; read it before you share it). For the
background sync, add the last lines of `logs/sync.log`: a failed cycle ends with `step=`, `reason=` or `errno=` (see
`t3sm help watcher`).
