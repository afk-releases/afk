import { currentPlaceNext, requestPlaceNext, settlePlaceNext } from "./store/bound/place-next";

/*
 * A kick-off's withdrawal of What to place next, a leaf above the store's
 * binding (AFK-12919, moved out of place-next.ts): a sitting's end calls it
 * (sitting.ts), and reached the whole of place-next.ts for it.
 */

/** The note a kick-off's withdrawal leaves on the item, which History shows. */
export const KICK_OFF_WITHDRAW_NOTE = "a kick-off you finished since changed the roadmap, so it comes again, prepared against Plan as the kick-off left it";

/**
 * A kick-off wins over a What to place next prepared before it (AFK-12526,
 * plan Verify F3): as its end is reached, an open one on the product is
 * withdrawn and a fresh one asked for with the same run-out, which the
 * close prepares against Plan as it leaves it. One still preparing is left
 * alone, since the close's preparing answers it. Whether it withdrew one.
 */
export async function withdrawForKickOff(productId: string): Promise<boolean> {
  const current = await currentPlaceNext(productId);
  if (current?.state !== "open") return false;
  if (!(await settlePlaceNext(current.id, "withdrawn", { note: KICK_OFF_WITHDRAW_NOTE }))) return false;
  await requestPlaceNext(productId, current.runOutAt, current.perDay);
  return true;
}
