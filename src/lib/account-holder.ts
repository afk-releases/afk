import { providerHasHolder, type Account } from "./domain/clients";
import { type Actor, type RoleScope } from "./domain/jobs";
import { peopleOf } from "./owners";
import { isFixtureIdentity, roleAt, type RoleWorld } from "./roles";
import { ACCOUNT_HOLD } from "./answers-queued";

/**
 * A subscription account serves only its holder (AFK-1053, P8 of the
 * multi-user plan). Anthropic's terms keep a Claude subscription to the one
 * person it belongs to, so afk never runs anyone else's work on it.
 *
 * A subscription names its holder, a person; a paid account (an API key,
 * Bedrock, Agent Platform, Foundry) has none and serves anyone. A session on
 * a subscription starts, wakes or revives only where:
 *
 * - its work's owner is the holder; or
 * - its work is unowned, and the holder is the only person holding a role
 *   at the session's scope.
 *
 * Otherwise it waits, under {@link ACCOUNT_HOLD}, until its client moves to
 * an account the owner may use or the work is reassigned to the holder. A
 * subscription nobody holds serves nobody. On a Mac the one person holds
 * every subscription and is the only person with a role, so nothing there
 * is ever held.
 */

// The hold reason lives with the browser-safe copy (`answers-queued.ts`).
export { ACCOUNT_HOLD };

/** The parts of an account the rule reads. */
export type HeldAccount = Pick<Account, "name" | "provider" | "holder">;

/**
 * Why this account won't serve this work, or null where it will. `people`
 * is everyone holding a role at the work's scope, by id; it's read only
 * for unowned work.
 */
export function accountRefusal(account: HeldAccount, owner: Actor | null, people: () => string[]): string | null {
  if (!providerHasHolder(account.provider)) return null;
  const holder = account.holder;
  if (!holder) return `${ACCOUNT_HOLD}: ${account.name} is a subscription nobody holds yet`;
  if (owner) {
    if (owner.id === holder.id) return null;
    return `${ACCOUNT_HOLD}: ${account.name} is ${holder.name}'s subscription, and ${owner.name} owns this work`;
  }
  const at = people();
  if (at.length === 1 && at[0] === holder.id) return null;
  return `${ACCOUNT_HOLD}: ${account.name} is ${holder.name}'s subscription, and this unowned work is at a scope others hold a role at too`;
}

/**
 * Everyone holding Admin, Member or Viewer at a scope, from above it
 * included. Never Proof session (AFK-9601): it holds no account and is no
 * one's colleague, so unowned work on a fixture board's held account still
 * runs while its holder is the only person there.
 */
export function peopleWithRoleAt(world: RoleWorld, scope: RoleScope): string[] {
  return peopleOf(world).filter((id) => !isFixtureIdentity(world, id) && roleAt(world, id, scope) !== null);
}

/**
 * The warning the client's and product's account pickers show (AFK-1053):
 * what a subscription would hold of that scope's work. Null for a paid
 * account, and on a scope where the holder is the only person anyway.
 */
export function pickerWarning(account: HeldAccount, people: string[]): string | null {
  if (!providerHasHolder(account.provider)) return null;
  if (!account.holder) return `${account.name} is a subscription nobody holds yet: work here waits until someone does, or another account is picked.`;
  if (people.length === 1 && people[0] === account.holder.id) return null;
  return `${account.holder.name}'s subscription: work owned by anyone else here waits for another account.`;
}

async function db() {
  return await import("./store/bound/accounts");
}

/**
 * A Mac's one person holds every subscription (AFK-1053): any with no
 * holder yet is given them at boot, so a Mac's line never stops and the
 * holder rides into a hub's restored board at its cutover.
 */
export async function holdMacSubscriptions(): Promise<number> {
  const { macPerson } = await import("./people");
  return await (await db()).holdUnheldSubscriptions(await macPerson());
}

/** Who holds a subscription a person adds (AFK-1053): them, or on a Mac its one person. */
export async function adderOf(req: Request): Promise<Actor | null> {
  const { actorFrom } = await import("./actor");
  const { macPerson } = await import("./people");
  const { onHub } = await import("./hub");
  return (await actorFrom(req)) ?? (onHub() ? null : await macPerson());
}
