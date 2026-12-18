import type { InboxItem, InboxTo } from "./domain/activity";
import { blockedOnPerson, type PersonState } from "./domain/person-state";
import { canActOn } from "./owners";
import type { RoleWorld } from "./roles";

/**
 * An Ask's `to` with the person it is blocked on (AFK-14300, Laurence's
 * answer 5): it stays with whoever it waits on, and also reaches the person
 * named, in their Yours, where they can still act on its product. Any other
 * item as it is.
 */
export function withBlock(item: Pick<InboxItem, "kind" | "product" | "ask">, to: InboxTo, world: RoleWorld): InboxTo {
  const state = askState(item);
  const person = blockedOnPerson(state);
  if (!person || !reachesProduct(world, person.id, item.product)) return to;
  return { ...to, people: withPerson(to.people, person.id), blockedOn: { id: person.id, by: state!.by.name } };
}

/** Where an Ask's person stands, where the item is an Ask and one is set. */
function askState(item: Pick<InboxItem, "kind" | "ask">): PersonState | null {
  return item.kind === "ask" ? (item.ask?.person ?? null) : null;
}

/** Whether a person can still act on the item's product. */
function reachesProduct(world: RoleWorld, personId: string, product: InboxItem["product"]): boolean {
  return !!product && canActOn(world, personId, { kind: "steer", scope: { kind: "product", id: product.id } });
}

/** The people an item reaches, with one more where they aren't among them. */
function withPerson(people: string[], personId: string): string[] {
  return people.includes(personId) ? people : [...people, personId];
}
