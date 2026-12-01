/** What a session's row says of it, read off the store (AFK-5218, moved out of `session-manager.ts`). */
import type { HereView } from "./domain/delivery-chains";
import type { RoleScope } from "./domain/jobs";
import type { HarnessSession } from "./domain/sessions";
import { getTodo } from "./store/bound/products";
import type { HereNow } from "./here-now";
import { loadRoleWorld, roleAt, roleLabel } from "./roles";

/**
 * The product whose work this session is doing, or null above every product.
 *
 * The one attribution a rest-verdict's ledger row carries (AFK-319). Resolved
 * here rather than left to `RESOLVED` to work out from a `session_id`,
 * because a row naming a todo-altitude session gets that *todo* derived for
 * it too — and a classifier call is what the platform costs to run, not what
 * the todo that happened to be resting cost. So the session is turned into a
 * product at the moment of writing, and then dropped.
 *
 * Read off the row for `sessionKind`'s reason: a revived session's row is the
 * only thing that survived.
 */
export async function productOfRow(session: HarnessSession): Promise<string | null> {
  if (session.altitude === "product") return session.attachId;
  if (session.altitude === "todo") return (await getTodo(session.attachId))?.productId ?? null;
  // A client session sits above every one of its products, so there is no
  // single product to charge and the row carries none. It still counts under
  // *other* on the Spend screen, where the week's total is what it adds to.
  return null;
}

/**
 * The scope a session's people hold their roles at (AFK-1038): its product,
 * or its client for a session above one, or All clients where it is neither.
 */
export async function roleScopeOfRow(session: HarnessSession): Promise<RoleScope> {
  if (session.altitude === "client") return { kind: "client", id: session.attachId };
  const productId = await productOfRow(session);
  return productId ? { kind: "product", id: productId } : { kind: "all" };
}

/** Who is here now in a session, each with their role at its scope (AFK-1038). */
export async function hereWithRoles(session: HarnessSession, here: readonly HereNow[]): Promise<HereView[]> {
  if (here.length === 0) return [];
  const scope = await roleScopeOfRow(session);
  const world = await loadRoleWorld();
  return here.map((p) => {
    const held = roleAt(world, p.id, scope);
    return { ...p, role: held ? roleLabel(held.role) : null };
  });
}

/**
 * What a Do's transcript calls the session its questions went to: its own
 * ref, or — for a Do or Chat, whose rows carry none (AFK-249) — its todo's,
 * which is the name that session goes by. Null only for an exploration born
 * before refs, which is then called by its title.
 */
export async function originRef(record: HarnessSession | null | undefined): Promise<string | null> {
  if (!record) return null;
  if (record.ref) return record.ref;
  return record.altitude === "todo" ? ((await getTodo(record.attachId))?.ref ?? null) : null;
}
