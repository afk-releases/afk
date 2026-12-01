import { certificationsFor, deferQuestion } from "./store/bound/deferred-questions";
import type { DeferredQuestion } from "./domain/cards";
import type { Actor } from "./domain/jobs";

/**
 * The DCO certification act (AFK-1042, P7 of the multi-user plan; AFK-1031
 * chose Apache-2.0 with a DCO). A repo whose work is offered to a public
 * upstream (`ProductRepo.dco`) lands a todo's work only once the todo's
 * owner has certified it to the Developer Certificate of Origin 1.1, once
 * per contribution: once per todo and repo. Dev Squad's own line needs none.
 *
 * The certification is a stored question `land` puts on the Do's session,
 * marked with the repo it certifies, so it reaches the owner as any Do's
 * question does (P5: their For you, or Your groups while the work is
 * unowned, where the first to answer owns it), and its answer, who gave it
 * and when, is the record. The owner's yes becomes their `Signed-off-by` on
 * each commit the lander lands for that todo on that repo.
 */

export const DCO_ANSWERS = { yes: "Certify", no: "Don't certify" } as const;

export const DCO_HEADER = "Certify DCO 1.1";

/** Where a todo's certification for a repo stands. */
export type Certification =
  | { state: "certified"; by: Actor; at: string }
  | { state: "declined"; by: Actor | null; at: string }
  | { state: "open"; id: string }
  | { state: "none" };

/** A certification question's standing: the newest one put that wasn't withdrawn. */
export function certificationFrom(rows: DeferredQuestion[]): Certification {
  const q = rows.find((r) => !r.withdrawnAt);
  if (!q) return { state: "none" };
  if (!q.answeredAt) return { state: "open", id: q.id };
  if (q.labels?.includes(DCO_ANSWERS.yes) && q.answeredBy) return { state: "certified", by: q.answeredBy, at: q.answeredAt };
  return { state: "declined", by: q.answeredBy, at: q.answeredAt };
}

/** Where this todo's certification for a repo stands. */
export async function certificationOf(todoId: string, repo: string): Promise<Certification> {
  return certificationFrom(await certificationsFor(todoId, repo));
}

/** The card's words: what the owner is asked to certify, and what their yes does. */
export function certificationQuestion(args: { ref: string; title: string; repo: string; diff: string }): string {
  const lines = args.diff.split("\n").filter(Boolean);
  const shown = lines.slice(0, 20);
  const more = lines.length > shown.length ? `\n…and ${lines.length - shown.length} more files` : "";
  return [
    `Do you certify ${args.ref}'s contribution to ${args.repo} under the Developer Certificate of Origin 1.1 (https://developercertificate.org)? ${args.repo}'s work is offered to a public upstream, so it lands only once its owner certifies it, given once for this todo.`,
    "",
    "By certifying, you state that:",
    "- (a) the contribution was created in whole or in part by you, or on your behalf, and you have the right to submit it under the open source licence indicated in the repo; or",
    "- (b) it is based on previous work that, to the best of your knowledge, is covered under an appropriate open source licence, and you have the right under that licence to submit it with modifications under the same licence; or",
    "- (c) it was provided to you by someone who certified (a), (b) or (c), and you have not modified it;",
    "- (d) and you understand that the contribution and a record of it, including your sign-off, are public and kept indefinitely.",
    "",
    `Your answer is recorded with your name and the time. A yes puts \`Signed-off-by: <your name and email>\` on each commit of ${args.ref}'s landings to ${args.repo}.`,
    "",
    `${args.ref}: ${args.title}`,
    ...(shown.length > 0 ? ["", "What it changes:", "", ...shown.map((l) => `- \`${l}\``)] : []),
  ].join("\n") + (more ? `\n- ${more.trim()}` : "");
}

/** Put the certification to the todo's owner, as a stored question on the Do's session. */
export async function putCertification(args: {
  productId: string;
  todoId: string;
  sessionId: string;
  ref: string;
  title: string;
  repo: string;
  diff: string;
}): Promise<DeferredQuestion> {
  return await deferQuestion({
    productId: args.productId,
    todoId: args.todoId,
    sessionId: args.sessionId,
    question: certificationQuestion(args),
    header: DCO_HEADER,
    options: [
      { label: DCO_ANSWERS.yes, description: `Each commit of ${args.ref}'s landings to ${args.repo} carries Signed-off-by: you.` },
      { label: DCO_ANSWERS.no, description: `Nothing of ${args.ref} lands on ${args.repo}.` },
    ],
    certifies: args.repo,
  });
}
