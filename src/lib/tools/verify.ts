import { z } from "zod";
import { FINDING_KINDS } from "../domain/chrome-status";
import { recordVerify } from "../verify";
import { roundOfSession } from "../verify-kinds";
import { recordRangeReview } from "../range-review";
import { recordPlanVerify } from "../plan-verify";
import { defTool, type HarnessTool } from "../harness-tool";
import { TODO_TITLE_HINT, todoTitleSchema } from "./catalogue";
import { foldMinorNotes } from "../minor-notes";

/**
 * How long a round's note may run, minor notes folded in: the bound `note`
 * had before minor notes came apart from it, since the folded text is that
 * same note, quoted whole in the Do's wake. An argument's bound, met at once
 * and in words, and the one bound on `minor_notes`: the handler checks the
 * folded text against it before anything reads a note.
 */
export const NOTE_MAX = 4000;

export function verifyTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "record_verify",
      "Record your verdict on the change, or the draft plan, you were woken to verify, once: `pass`, where it holds against the todo with the plan and design, the product's policies and the Do's proof, with what you weighed in `note` and any minor notes in `minor_notes`, each naming the rule it departs from, where it departs from one; or `send_back`, with findings. Each finding names the rule it breaks, where, why it matters and the fix, with a kind (the role a dispute about it goes to) and a severity. Number findings `F1`, `F2`…, and keep an earlier round's id for the same finding, so a finding the Do disputed and you raise again is known as argued twice and goes up the questions chain. A pass whose minor note names a rule whose statement sends a change back however small is refused, and the round keeps that rule: send the change back with the note as a finding, or, where the change meets the rule after all, pass with `meets` giving why for each such rule, with or without the note; dropping or rewording the note owes the same reason. Follow any ruling the brief names. Where the brief shows the shape gate is unmet, a pass is refused until the change's Architecture change is accepted or the consultation on it answered, or a person's ruling lifts it. A pass opens `land` for this change, and for any rebase of it that leaves the diff unchanged. Your Do is revived with the verdict at once, and this session ends once the turn is over. A release Verify of a delivered range (AFK-1749) records `pass` or `fail` instead: a pass meets the `range` line of the chain step, and a fail blocks the delivery and files a todo for each finding's fix, titled by the finding's `title`, or cites the earlier fix the brief lists for it (`cites`).",
      {
        verdict: z.enum(["pass", "send_back", "fail"]).describe("A Do's Verify passes or sends back; a release Verify of a range passes or fails"),
        findings: z
          .array(
            z.object({
              id: z.string().regex(/^F\d{1,3}$/).describe("F1, F2…; an earlier round's id for the same finding"),
              kind: z.enum(FINDING_KINDS).describe("Whose question a dispute about it is: product, ux, verification, ops, security, or architecture for one on the shape gate, which goes to the architect"),
              severity: z.enum(["blocker", "major", "minor"]),
              rule: z.string().min(1).max(500).describe("The rule it breaks, and the policy or document that states it"),
              where: z.string().min(1).max(500).describe("Where: file:line, a route, a screen"),
              why: z.string().min(1).max(2000).describe("Why it matters"),
              fix: z.string().min(1).max(2000).describe("The fix"),
              title: todoTitleSchema(true, `Only a release Verify that fails fills this, for the todo the finding files. ${TODO_TITLE_HINT}`),
              cites: z
                .string()
                .regex(/^[A-Z][A-Z0-9]*-\d+$/)
                .optional()
                .describe("Only a release Verify that fails fills this: the ref of an earlier fix todo the brief lists for this same finding, cited instead of filing it again"),
            }),
          )
          .max(30)
          .default([]),
        note: z.string().max(NOTE_MAX).optional().describe("What you weighed"),
        minor_notes: z
          .array(
            z.object({
              rule: z.string().min(1).optional().describe("The rule it departs from, and the policy that states it; left out where it departs from none"),
              note: z.string().min(1).max(NOTE_MAX).describe("The note"),
            }),
          )
          .optional()
          .describe("A pass's minor notes"),
        meets: z
          .array(
            z.object({
              rule: z.string().min(1).describe("A rule this round refused a pass for, or that a minor note names, sending a change back however small, with the policy that states it"),
              why: z.string().regex(/\S/, "a `why` says why the change meets the rule, so it can't be empty").max(NOTE_MAX).describe("Why the change meets it after all"),
            }),
          )
          .optional()
          .describe("A pass's reason, for each rule sending a change back however small that it was refused for or its notes name, that the change meets it after all"),
      },
      async ({ verdict, findings, note: weighed, minor_notes, meets }) => {
        const note = foldMinorNotes(weighed, minor_notes, meets);
        if ((note?.length ?? 0) > NOTE_MAX) throw new Error(`\`note\`, \`minor_notes\` and \`meets\` together run to ${note!.length} characters, past ${NOTE_MAX}: shorten them`);
        // Which kind of Verify this is, asked once (AFK-2008): a release Verify's verdict holds or frees a delivery, a plan Verify's reaches its exploration, a Do's its Do.
        const of = await roundOfSession(sessionId);
        if (of?.kind === "range") {
          const rr = await recordRangeReview(sessionId, { verdict: verdict === "pass" ? "pass" : "send_back", findings, note });
          if (typeof rr === "string") throw new Error(rr);
          return JSON.stringify({ outcome: rr.outcome, findings: rr.review.findings.length, ...(rr.review.fixTodos.length ? { filed: rr.review.fixTodos } : {}), next: "The delivery has your verdict. Nothing more is yours: end your turn." });
        }
        if (verdict === "fail") throw new Error("a Do's Verify, or a plan Verify, passes or sends back: `fail` is a release Verify's");
        if (of?.kind === "plan") {
          const plan = await recordPlanVerify(sessionId, { verdict, findings, note });
          if (typeof plan === "string") throw new Error(plan);
          if (plan) return JSON.stringify({ round: plan.verification.round, outcome: plan.outcome, findings: plan.verification.findings.length, next: "Your exploration now has the verdict. Nothing more is yours: end your turn." });
        }
        const r = await recordVerify(sessionId, { verdict, findings, note, minorNotes: minor_notes, meets });
        if (typeof r === "string") throw new Error(r);
        return JSON.stringify({ round: r.verification.round, outcome: r.outcome, findings: r.verification.findings.length, next: "Your Do now has the verdict. Nothing more is yours: end your turn." });
      },
    ),
  ];
}
