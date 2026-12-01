import { BY_PLATFORM } from "./domain/todos";
import type { Store } from "./store";

/**
 * A seed run in quiet mode (AFK-7342, the hub chart's `seed.quiet`): the
 * fixture board as seed-tier makes it, with nothing on it that starts a
 * session. A rehearsal's hub seeds the tier's board, and pressing Resume on
 * its cell would otherwise start the seed's role wakes and Dos on the
 * rehearsal's Claude key: so every standing role goes off, every row on Plan
 * and every upkeep place is taken back, every todo leaves Activity with a
 * stop, which the sweep never starts past, and every open incident mark goes,
 * since an incident starts ahead of everything placed. The bring-up's first
 * session is then the one its Do starts by Start, which lifts a stop.
 */
export async function quietBoard(store: Store): Promise<string> {
  let roles = 0;
  let rows = 0;
  let upkeep = 0;
  let cards = 0;
  let incidents = 0;
  const products = await store.listProducts();
  for (const product of products) {
    for (const role of product.rolesOn) {
      await store.setProductRole(product.id, role, false);
      roles++;
    }
  }
  for (const row of await store.listPlacements()) {
    if (row.position === null) continue;
    await store.unplaceRow(BY_PLATFORM, row.productId, row.key);
    rows++;
  }
  for (const product of products) {
    for (const todo of await store.listTodosForProduct(product.id)) {
      if (todo.upkeepPosition !== null) {
        await store.setUpkeepPosition(BY_PLATFORM, todo.id, null);
        upkeep++;
      }
      // Taking a card off clears its incident too.
      if (todo.onActivityAt !== null) {
        await store.setTodoOnActivity(BY_PLATFORM, todo.id, false);
        cards++;
      } else if (todo.state === "open" && todo.incident !== null) {
        await store.setTodoIncident(BY_PLATFORM, todo.id, null);
        incidents++;
      }
    }
  }
  return `quiet: ${roles} standing roles off, ${rows} rows and ${upkeep} upkeep places unplaced, ${cards} todos off Activity, ${incidents} incident marks cleared`;
}
