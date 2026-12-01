import { type SessionJob } from "../domain/jobs";
import { isRoleJob } from "../domain/sessions";
import type { VerifyKind } from "../verify-rounds";

/**
 * Who may call query_history, and as which role (AFK-652, under AFK-856's Ops
 * policy amendment), decided from the session the surface belongs to:
 *
 * - any session on product afk, whatever its job, reads the whole board as
 *   the platform role: afk is the platform, and its Dos diagnose it and run
 *   its measures from raw rows;
 * - an exploration or a role on any other product reads, as the scoped
 *   role, the rows of the products it reaches (AFK-993: its client's unless
 *   kept apart, and what a grant opens), and never product afk's sessions;
 * - anyone else (a Do, a Chat or a pass on another product) is refused, and
 *   told an exploration on its product can read it.
 *
 * Product afk is the one whose slug `AFK_HISTORY_PLATFORM` names, `afk` by
 * default, so a tier can name a fixture stand-in.
 */
export const PLATFORM_SLUG = () => process.env.AFK_HISTORY_PLATFORM || "afk";

/**
 * Whether a product is afk's own (AFK-2567): the one fact every reader of
 * "afk's own" asks, the seat (`resolveSeat`), route timings' `afkOf`, the
 * release modules and history's reach alike, so none of them names the slug.
 */
export function isPlatformProduct(product: { slug: string | null }): boolean {
  return product.slug === PLATFORM_SLUG();
}

/**
 * Whether a session with this job, on afk's own product or another, reads
 * history at all: what `historyReach` refuses on, for the surface that
 * serves query_history and read_session (AFK-2567) to ask without a client.
 */
export function readsHistory(job: SessionJob | null | undefined, platform: boolean): boolean {
  return platform || job === "explore" || isRoleJob(job);
}

/**
 * Whether a session reads a product's history by date (AFK-10237): an
 * exploration or a role, on any product, afk's own included, and never a
 * Do, a Verify, a Chat or a pass. Narrower than `readsHistory` on afk,
 * which serves every session there: list_explorations, read_spend (AFK-10241)
 * and the reads beside them keep off a Do's tool list everywhere
 * (AFK-10209), so no session is handed what its own todo cost (AFK-1030).
 */
export function readsByDate(job: SessionJob | null | undefined): boolean {
  return job === "explore" || isRoleJob(job);
}

/**
 * Whether a session reads its plan round's exploration and no other session
 * (AFK-6285, on the Security lead's word): a plan Verify on a product that
 * isn't afk, which `readsHistory` refuses, so it can see the decisions the
 * user made in the conversation its draft came from. It is served
 * read_session alone, never query_history, and read_session's call holds it
 * to that one session while the round runs, as the scoped client role.
 */
export function readsRoundExploration(job: SessionJob | null | undefined, platform: boolean, verifyKind: VerifyKind | undefined): boolean {
  return !readsHistory(job, platform) && job === "verify" && verifyKind === "plan";
}

export type HistoryReach =
  | { role: "platform" }
  | { role: "client"; clientId: string }
  | { refused: string };

export function historyReach(caller: {
  job: SessionJob | undefined;
  productSlug: string;
  clientId: string;
}): HistoryReach {
  const platform = isPlatformProduct({ slug: caller.productSlug });
  if (platform) return { role: "platform" };
  if (readsHistory(caller.job, platform)) return { role: "client", clientId: caller.clientId };
  return {
    refused:
      "query_history serves explorations and roles on this product, and every session on afk itself, not a Do, a Chat or a pass here. An exploration on this product can read its history; a session still live can be messaged; and this product's todos and documents are read with the harness's other tools.",
  };
}
