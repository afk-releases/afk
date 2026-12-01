import { z } from "zod";
import { cappedText } from "./catalogue";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * How long an agenda row may be. Exported so the test that guards the tool
 * description can assert the two numbers are actually in it — they are the
 * only place the agent learns them (see the note at `set_agenda`).
 */
export const AGENDA_DECISION_MAX = 80;
export const AGENDA_ANSWER_MAX = 120;

/** `set_agenda`: the decisions a session will put to a human, declared before it asks. */
export function agendaTools(): HarnessTool[] {
  return [
    /*
     * The only tool on this surface with a nested schema, and that costs it
     * something the flat ones get for free: an array element's field metadata
     * does not survive the SDK's conversion. What the agent is handed is
     * `decision: { type: "string" }` — no description, and no `maxLength`.
     * (Playwright's `browser_fill_form` keeps its nested descriptions, so it
     * is this conversion and not the renderer.) AFK-93 measured the cost on
     * the first session to use the tool: 148 characters, then 82, then 72 —
     * two rejections before a first question, because nothing the agent could
     * read said 80.
     *
     * So both caps are written into the *tool* description, which does reach
     * it, and `cappedText` supplies the other half of the house pattern — a
     * rejection that names the maximum and the overshoot rather than only the
     * length sent. Move either number and the description moves with it.
     */
    defTool(
      "set_agenda",
      `The decisions you need settled, declared before you start asking. Questioning goes one at a time, which without this leaves the human unable to tell whether one question remains or eight — every one arrives as a surprise. Call it with the whole list before your first question, and again after each answer, in the same turn as the question that answer opened — a separate turn adds nothing but a round trip. A decision carrying an \`answer\` is settled, and the first without one is what you are asking now; a decision runs to at most ${AGENDA_DECISION_MAX} characters and an answer to ${AGENDA_ANSWER_MAX}. The list you send replaces the last one entirely, so it is free to grow and shrink as answers open branches and close them — the surface says "4 of ~7", and the tilde marks that. Nothing is stored: the call is the record, and the human sees the list beside the question they are answering.`,
      {
        decisions: z
          .array(
            z.object({
              decision: cappedText("a decision", AGENDA_DECISION_MAX)
                .trim()
                .min(1)
                .describe("What has to be settled, in a few words — the subject, not the question"),
              answer: cappedText("an answer", AGENDA_ANSWER_MAX)
                .trim()
                .min(1)
                .optional()
                .describe("What was chosen — present only once it is settled"),
            }),
          )
          .min(1)
          .max(20)
          .describe("Every decision, in the order you will put them, settled ones included"),
      },
      ({ decisions }) => {
        const settled = decisions.filter((d) => d.answer).length;
        return JSON.stringify({
          settled,
          of: decisions.length,
          asking: decisions.find((d) => !d.answer)?.decision ?? null,
        });
      },
    ),
  ];
}
