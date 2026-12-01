import { z } from "zod";
import { defTool, type HarnessTool } from "../harness-tool";
import type { SessionHooks } from "../session-channels";

/** How long the go-ahead check's reading may run: what its next holder reads beside the batch. */
export const READING_MAX = 4000;

/**
 * afk's go-ahead check's one tool beside `answer_questions` (AFK-10942):
 * passing the whole batch on, with its reading, to whoever would have had it.
 */
export function goAheadTools(hooks?: SessionHooks): HarnessTool[] {
  if (!hooks?.passOn) return [];
  const passOn = hooks.passOn;
  return [
    defTool(
      "pass_on",
      `Pass the whole plan go-ahead you were started on to whoever would have had it without you: the session that filed the todo, then the standing role its kind names, which answer it as though you had not seen it. Use it where any question in the batch holds a call that is a role's or a person's, as your briefing lists them, and never for part of the batch. \`reading\` (at most ${READING_MAX} characters) says what you checked and found, and names the call and whose it is: whoever answers reads it beside the batch and starts from it. Then end your turn.`,
      {
        todo: z.string().min(1).describe("The todo's ref, as the batch's message names it"),
        reading: z.string().min(1).max(READING_MAX).describe("What you checked and found, and the call and whose it is"),
      },
      async ({ todo, reading }) => await passOn(todo, reading),
    ),
  ];
}
