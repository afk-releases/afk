import type { ProductRepo } from "./domain/products";
import type { RepoGuard, RepoGuardsProposal } from "./session-channels";

/*
 * Which of a session's `update_repo` changes loosen a repo's guards
 * (AFK-2003), and so wait on the user's card: a guardrail decision, held as
 * guardrail code is (.afk/guardrails.yaml). The Settings route is an Admin's
 * own act and doesn't come here.
 */

/** Each guard's value on a repo row, under the name `update_repo` takes. */
export const guardOf = (r: ProductRepo, guard: RepoGuard): boolean =>
  guard === "auto_push" ? r.autoPush : guard === "public" ? r.public : r[guard];

/**
 * The guards a call loosens on `before` (AFK-2003): `public`, `dco` and
 * `lander` switched off, `auto_push` switched on, and `toolchain` moved either
 * way, since it picks the devcontainer every session's image is built from.
 * Anything else the call changes tightens a guard, or leaves it as it is.
 */
export function loosenedGuards(
  before: ProductRepo,
  others: ProductRepo[],
  asked: Partial<Record<RepoGuard, boolean>>,
): RepoGuardsProposal["changes"] {
  const changes: RepoGuardsProposal["changes"] = [];
  for (const guard of ["public", "dco", "lander", "auto_push", "toolchain"] as const) {
    const proposed = asked[guard];
    const current = guardOf(before, guard);
    if (proposed === undefined || proposed === current) continue;
    const loosens = guard === "toolchain" || (guard === "auto_push" ? proposed : !proposed);
    if (!loosens) continue;
    const from = guard === "toolchain" && proposed ? others.find((o) => o.toolchain)?.name : undefined;
    changes.push({ guard, current, proposed, ...(from ? { from } : {}) });
  }
  return changes;
}
