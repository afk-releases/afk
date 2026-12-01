import type { SessionJob } from "./domain/jobs";
import type { HarnessSession } from "./domain/sessions";
import type { Todo } from "./domain/todos";
import { pushPrefix, type PushGrant } from "./push-hook";
import { hashToken } from "./sign-in";

/**
 * The jobs that push nothing to afk's remote (AFK-1746): a Verify reviews in
 * its own clone and returns, and afk's go-ahead check reads a read-only one
 * (AFK-10942), so neither is given a push namespace. Any other product
 * session pushes under its own ref.
 */
const PUSHES_NOTHING: ReadonlySet<SessionJob> = new Set<SessionJob>(["verify", "go_ahead"]);

/**
 * Who a session is to afk's remote: the product it may push into and its
 * namespace (AFK-650, ADR 0056). A session on a todo is named by the todo's
 * ref, so a revived or restarted Do on the same todo finds its branches where
 * it left them; a product session (an exploration, a role) by its own ref
 * where it has one, else its id. A client session belongs to no product, and
 * pushes nowhere; nor does a Verify (AFK-1746), which reviews read only and
 * lands nothing.
 *
 * A module of its own (AFK-2214) so `.afk/guardrails.yaml` holds the decision
 * without holding the rest of `git-remote.ts`, or the job table its
 * `pushesNothing` flag used to sit in.
 */
export async function sessionPushScope(
  session: Pick<HarnessSession, "id" | "altitude" | "attachId" | "ref"> & { job?: HarnessSession["job"] },
  todoOf: (id: string) => Promise<Pick<Todo, "ref" | "productId"> | null>,
): Promise<{ productId: string; ref: string } | null> {
  if (session.altitude === "todo") {
    const todo = await todoOf(session.attachId);
    return todo ? { productId: todo.productId, ref: todo.ref } : null;
  }
  if (session.altitude === "product") return session.job && PUSHES_NOTHING.has(session.job) ? null : { productId: session.attachId, ref: session.ref ?? session.id };
  return null;
}

/**
 * Whether a request to afk's remote is a push: receive-pack itself, or the
 * refs advertisement that starts one. Anything else is a read.
 */
export function isPushRequest(rest: string, query: URLSearchParams): boolean {
  return rest === "git-receive-pack" || (rest === "info/refs" && query.get("service") === "git-receive-pack");
}

/**
 * What a push to one of a product's repos may write (AFK-2257, out of the git
 * route): only a live session's token pushes, only into its own product's
 * repos, and only under its own namespace, which comes from the store and
 * never from the request. Store reads are passed in, so this module decides
 * and holds no store.
 *
 * A repo of a product afk doesn't manage (`managed: false`, AFK-2651) is a
 * read-only mirror of another team's: nothing pushes into it, in any
 * namespace, a session's own `s/<ref>/` included, whoever's token it is.
 */
export async function pushGrant(
  authorization: string | null,
  repo: { productId: string; name: string; managed: boolean },
  store: {
    sessionWithRunnerToken: (tokenHash: string) => Promise<string | null>;
    getSession: (id: string) => Promise<HarnessSession | null>;
    getTodo: (id: string) => Promise<Pick<Todo, "ref" | "productId"> | null>;
  },
): Promise<{ grant: PushGrant } | { refusal: string }> {
  if (!repo.managed) {
    return {
      refusal: `${repo.name} is a read-only mirror of a repo another team keeps: afk reads it and never pushes into it, in any namespace, s/<ref>/ included. Nothing was pushed.`,
    };
  }
  const bearer = /^Bearer (.+)$/.exec(authorization ?? "")?.[1];
  const sessionId = bearer ? await store.sessionWithRunnerToken(hashToken(bearer)) : null;
  const session = sessionId ? await store.getSession(sessionId) : null;
  if (!session) {
    return {
      refusal:
        "afk's remote takes a push only with a live session's token, which afk gives every session it runs in its git config. Only the lander writes main.",
    };
  }
  const scope = await sessionPushScope(session, store.getTodo);
  if (!scope || scope.productId !== repo.productId) {
    return { refusal: `This session pushes only into the repos of its own product, and ${repo.name} is not one of them.` };
  }
  return { grant: { prefix: pushPrefix(scope.ref), user: `session:${session.id}` } };
}
