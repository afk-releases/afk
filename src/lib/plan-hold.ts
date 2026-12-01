import type { HookCallbackMatcher, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

/**
 * The plan step, held by the platform (AFK-9117): a Do's first write to a
 * file is refused until a question has been put on its todo by
 * `ask_questions`, from any session on that todo, its earlier ones included.
 * Words alone hadn't held it: AFK-1417 saw three of three pilot Dos put no
 * question about the work, and in the Kiro Auto replay two of three Dos
 * edited before asking anything.
 *
 * One `PreToolUse` hook holds it on both engines. Claude Code runs it before
 * an Edit, a Write or a NotebookEdit; a Kiro session's runner runs the same
 * table in its permission answer (`guardrails/acp-hooks.ts`), under the name
 * `kiro-tools.ts` maps each call to: `fs_write` and `fs_append` reach it as
 * Write, `str_replace` as Edit, and `delete_file`, which has no Claude Code
 * twin, under its own name. The Kiro names themselves are matched too, for a
 * call no mapping renamed.
 *
 * Only a Do is held: a Verify, a role and an exploration are built on other
 * specs, and session-runner.ts wires this for a Do alone. A write through
 * the shell passes it, as it passes the checkout guard (AFK-353); its first
 * push to afk's remote meets the same hold there (`pushHoldRefusal`,
 * AFK-9598), which no engine and no form of command gets past.
 *
 * Once a read finds a question, the hook stops reading: nothing takes a
 * question back off a todo. A read that fails lets the call through, as a
 * failed hook does.
 */

/** The tools whose call writes a file, by the names a Do's hook table meets them under. */
export const PLAN_HOLD_TOOLS = ["Edit", "Write", "NotebookEdit", "delete_file", "fs_write", "fs_append", "str_replace"] as const;

export const PLAN_HOLD_MATCHER = `^(${PLAN_HOLD_TOOLS.join("|")})$`;

/**
 * What `askQuestions` records once a batch has passed its checks, on the
 * asking session (`session-asking.ts`). A batch of drafted loose ends is
 * handed off, never asked, so it records none.
 */
export const QUESTION_PUT_EVENT = "question_put";

/**
 * The events that show a question was put on a todo: `question_put`, and for
 * a todo asked before it was recorded, the events each route of a question
 * leaves on the asking session — answered on a card, stored, held for a role,
 * answered or forwarded by the todo's filer.
 */
export const QUESTION_EVENTS = [QUESTION_PUT_EVENT, "question_answered", "questions_deferred", "questions_held", "origin_answered", "origin_forwarded"] as const;

/** The refusal a held write meets. */
export const PLAN_HOLD_REFUSAL =
  "afk holds a Do's first edit until a question about the work is on its todo, and none is yet. Put what you will build, and any finding that could change it, on an `ask_questions` card first, then make this edit again: once one question is on the todo, no edit of yours is held.";

/** The refusal a held push meets, as git prints it beneath `remote:`. */
export const PLAN_HOLD_PUSH_REFUSAL =
  "afk holds a Do's first push until a question about the work is on its todo, and none is yet. Put what you will build, and any finding that could change it, on an `ask_questions` card first, then push again: once one question is on the todo, no push of yours is held. Nothing was pushed.";

/**
 * The plan step's hold at afk's remote (AFK-9598): a Do's push, refused
 * until a question is on its todo, as its first edit is. A write through the
 * shell passes the hook above, but none of it is work anyone sees until it
 * is pushed, and the remote meets every push alike, whichever engine ran it
 * and however the command was spelt. Any other session pushes unheld. `asked`
 * reads the todo as the hook's does; a read that fails lets the push
 * through, as a failed hook lets an edit.
 *
 * A Do on a scripted account pushes unheld (AFK-11281): the hold is there to
 * make a model put its plan before it builds, and afk's scripted CLI runs a
 * fixed script and calls no model, so holding it proves nothing and stops
 * the soak load's Dos, whose first step is a push. The edit hold above stays
 * on a scripted Do on purpose: copies drive it through the scripted CLI's
 * `write` step (AFK-9117), so the two holds are not to be evened up.
 * `scripted` reads the session's spawn account; one it can't read counts as
 * not scripted, so the question decides.
 */
export async function pushHoldRefusal(
  session: { altitude: string; attachId: string; job: string },
  asked: (todoId: string) => Promise<boolean>,
  scripted: () => Promise<boolean> = async () => false,
): Promise<string | null> {
  if (session.altitude !== "todo" || session.job !== "do") return null;
  if (await scripted().catch(() => false)) return null;
  try {
    return (await asked(session.attachId)) ? null : PLAN_HOLD_PUSH_REFUSAL;
  } catch {
    return null;
  }
}

/**
 * The hold for a Do on `todoId`. `asked` reads whether a question is on the
 * todo yet (`todoHasEventOf` over `QUESTION_EVENTS`); its first true answer
 * is kept for the rest of the session.
 */
export function planHoldHooks(asked: () => Promise<boolean>): HookCallbackMatcher[] {
  let put = false;
  return [
    {
      matcher: PLAN_HOLD_MATCHER,
      hooks: [
        async (input) => {
          const pre = input as PreToolUseHookInput;
          if (put || !(PLAN_HOLD_TOOLS as readonly string[]).includes(pre.tool_name)) return { continue: true };
          try {
            put = await asked();
          } catch {
            return { continue: true };
          }
          if (put) return { continue: true };
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: PLAN_HOLD_REFUSAL,
            },
          };
        },
      ],
    },
  ];
}
