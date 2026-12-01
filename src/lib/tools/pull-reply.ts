import { z } from "zod";
import { defTool, type HarnessTool } from "../harness-tool";
import { sessionPushScope } from "../push-scope";
import { getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { replyOnPull, ReplyRefused } from "../pull-requests/reply";

/**
 * `reply_on_pull_request` (AFK-10414): a Do's reply on the pull request its
 * own landing opened, on a repo that lands through pull requests. afk's
 * server posts it, opening with a line naming afk and the todo, once it has
 * passed the redaction rules and, on a public repo, the public guard
 * (`pull-requests/reply.ts`). A refusal comes back as the call's answer,
 * naming why nothing was posted.
 */
export function pullReplyTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "reply_on_pull_request",
      "Reply on the pull request your own landing opened, on a repo whose landing line says it lands by pull request: to answer a review or comment you were woken with, such as saying why a finding's shape is inherent, or what your next push changes. afk's server posts it on GitHub through the token the repo lands through, so it shows there under that person's name, and opens it with **afk, for <your ref>:** so it never reads as them speaking. Name review_comment, a comment on a line's id as the wake quotes it (comment N), to reply in its thread; or review, a review's id (review N), to answer it on the conversation with a link to it, since a review's own text has no thread; or neither, for a comment on the conversation. Refused, with nothing posted, for a pull request no landing of your todo opened, one no longer open, a repo that doesn't land through pull requests, an id not on that pull request, text afk's redaction rules match, and on a public repo text naming another client or an identifier from this product's private repos. The reply is recorded on the landing, and the answer gives the text as posted and its link. A reply lands nothing: push and call land again for a change, or call land again as it is where nothing needs changing.",
      {
        repo: z.string().min(1).max(64).describe("The repo's name, as the briefing names it"),
        pull_request: z.number().int().positive().describe("The pull request's number, as land's `opened` and your wake name it"),
        body: z.string().min(1).max(20_000).describe("The reply in markdown, after afk's opening line. Never quote a secret or @-mention a person."),
        review_comment: z.number().int().positive().optional().describe("A comment on a line's id (comment N in the wake): the reply goes in its thread"),
        review: z.number().int().positive().optional().describe("A review's id (review N in the wake): the reply answers it on the conversation"),
      },
      async ({ repo, pull_request, body, review_comment, review }) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        if (session.altitude !== "todo" || !scope || scope.productId !== opts.productId) throw new Error("only a Do replies on its pull request, and this session is on no todo of this product");
        try {
          const reply = await replyOnPull({ productId: opts.productId, sessionId: opts.sessionId, ref: scope.ref, repo, pull: pull_request, body, reviewComment: review_comment, review });
          return JSON.stringify({ posted: true, repo, pullRequest: pull_request, kind: reply.kind, url: reply.url, text: reply.body });
        } catch (e) {
          if (e instanceof ReplyRefused) return JSON.stringify({ posted: false, repo, pullRequest: pull_request, refused: e.message });
          throw e;
        }
      },
    ),
  ];
}
