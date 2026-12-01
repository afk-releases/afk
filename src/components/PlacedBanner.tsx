"use client";

import { TerminalSquare } from "lucide-react";
import type { Shell } from "./terminal-types";

/**
 * The strip above a terminal a session put a command into (AFK-276).
 *
 * The one thing a person walking up to this screen has to know is that the
 * line sitting at the prompt is not one they typed and has not run — because
 * everything else about the screen says shell, and a shell is a place where
 * what you are looking at has already happened.
 *
 * It goes when a carriage return reaches the shell (`shell-host.ts`), and not
 * before: what the sentence promises is that nothing has run, and the first
 * thing typed into a placed command is very often the secret it was placed to
 * receive. A banner that went at that keystroke would read as "it ran" over a
 * line that has not. That is also why `placed` is read before anything else
 * below — a carriage return during the placing window ends this banner even
 * though the placement itself is still on its way.
 *
 * Its own component because it appears in two frames that belong to someone
 * else — the drawer at `lg` and up, the phone sheet below it (AFK-275) — and
 * the words in it are this todo's while the layout around it is theirs.
 *
 * It has two sentences and not one (AFK-298), because the shell opens before
 * the command reaches it — about 1.3s on an idle machine and up to fourteen
 * on a loaded one, since the placement waits on the line editor's own signal:
 *
 *  - **Placing.** "edit it, then press Enter" over an empty prompt is an
 *    instruction nobody can follow, so the strip says what is on its way
 *    instead. It keeps "Nothing has run", which is the one thing this banner
 *    exists to say and is true either side of the landing. No spinner: the
 *    command card's placing state spins because the spinner stands in for a
 *    button pair it is withholding, and this strip is never withheld — a
 *    spinner above a terminal reads as "still loading".
 *  - **Placed**, the sentence this banner was written for.
 *
 * A shell that is over gets neither. One that dies before its line editor
 * ever speaks stays `placing` for ever, by `shell-host.ts`'s rule, so without
 * that it would promise a command that is never coming; and the shell's own
 * "This shell exited" banner underneath is the whole story either way.
 */
export default function PlacedBanner({ shell }: { shell: Shell }) {
  if (!shell.placed || shell.exited || shell.ended) return null;
  const by = shell.placed.by;
  return (
    <p className="flex shrink-0 items-center gap-2.5 bg-primary-wash px-3.5 py-1.5 text-xs">
      <TerminalSquare className="size-3.5 shrink-0 text-primary" aria-hidden />
      {shell.placing ? (
        <span>
          {by ? `The ${by} session` : "A session"} is putting a command at this prompt. Nothing has
          run.
        </span>
      ) : (
        <span>
          Placed by {by ? `the ${by} session` : "a session"}. Nothing has run: edit it, then press
          Enter.
        </span>
      )}
    </p>
  );
}
