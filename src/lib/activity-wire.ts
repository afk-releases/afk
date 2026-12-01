import { listedFromWire, listedOnWire, type ListedTodoOnWire } from "./domain/todos";
import { UNSENT_ON_ACTIVITY, type ActivityCardDefault, type ActivityCardOnWire, type ActivityTodo, type ActivityTodoCard } from "./domain/route-contracts";
import { NO_NEEDS, NO_PLACING } from "./todo-reading";

/**
 * What an idle card holds in each field `cardOnWire` leaves off where the
 * card holds it (AFK-8801): no session, attachment, filer, epic, needs,
 * placing, Verify, landing line or wait. On the budgets' board these were
 * some 350 bytes of a 2,165-byte card.
 */
const CARD_DEFAULTS: Pick<ActivityTodoCard, ActivityCardDefault> = {
  session: null,
  attachments: [],
  filedBy: null,
  epic: null,
  needs: NO_NEEDS,
  placing: NO_PLACING,
  classifying: false,
  verify: null,
  quietSince: null,
  unpushed: null,
  queued: null,
  chain: null,
  retryComing: false,
};
const DEFAULT_TEXT = Object.fromEntries(Object.entries(CARD_DEFAULTS).map(([k, v]) => [k, JSON.stringify(v)]));

/** The card's own optional fields, left off where null, which every reader takes as absent. */
const OPTIONAL_NULLS = ["landing", "retryHeld", "verifyHeld"] as const satisfies readonly (keyof ActivityTodoCard)[];

/**
 * A card as `/api/activity?cards=lean` sends it (AFK-8801): its todo without the
 * fields Activity never reads (`UNSENT_ON_ACTIVITY`) and with its null
 * fields left off (`listedOnWire`), and the card without each field that
 * holds an idle card's value.
 */
export function cardOnWire(card: ActivityTodoCard): ActivityCardOnWire {
  const todo = listedOnWire(without({ ...card.todo }, UNSENT_ON_ACTIVITY, () => true) as ListedTodoOnWire);
  const idle = without({ ...card, todo }, Object.keys(DEFAULT_TEXT), (v, k) => JSON.stringify(v) === DEFAULT_TEXT[k]);
  return without(idle, OPTIONAL_NULLS, (v) => v === null) as ActivityCardOnWire;
}

/** `out` without each of `keys` whose value `drop` says to leave off. */
function without(out: Record<string, unknown>, keys: readonly string[], drop: (value: unknown, key: string) => boolean): Record<string, unknown> {
  for (const k of keys) if (drop(out[k], k)) delete out[k];
  return out;
}

/** A card as `cardOnWire` sent it, whole again: its todo's nulls and its idle fields put back. */
export function cardFromWire(wire: ActivityCardOnWire): ActivityTodoCard {
  const todo = without({ ...listedFromWire(wire.todo as ListedTodoOnWire) }, UNSENT_ON_ACTIVITY, () => true);
  return { ...CARD_DEFAULTS, ...wire, todo: todo as ActivityTodo };
}
