/**
 * The e2e board's Team (AFK-14974), for `team-item.still.spec.ts`: the
 * team *Payments platform* of the product *Team item*'s client, held by
 * nobody, so it is in the Inbox, with three requests from the product's
 * work: one never raised, one raised at a meeting two days ago, and one
 * answered in full yesterday, as *Record an answer…* leaves it.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { Store } from "../src/lib/store";

export const TEAM_ITEM_TEAM = "Payments platform";

type SeedStore = Pick<Store, "createProduct" | "createTodo" | "createTeam" | "fileHold" | "recordEvents" | "setTodoState" | "setRequestClosed">;

export async function seedTeamItem(store: SeedStore, clientId: string): Promise<void> {
  const product = await store.createProduct("Team item", { clientId, ask: "Holds the requests a Team in the Inbox shows (AFK-14974).", todoPrefix: "TMI" });
  const work = await store.createTodo(product.id, "Refunds go back to the cards an order was paid with", { creator: "human" });
  const team = await store.createTeam({ clientId, name: TEAM_ITEM_TEAM, people: [{ name: "Dev Patel", role: "Tech lead" }, { name: "Hannah Webb", role: "Product owner" }], holderPersonId: null, productIds: [], by: null });
  const file = async (title: string, need: string, kind: "know" | "have_done" = "know") =>
    (
      await store.fileHold({
        productId: product.id,
        hold: "request",
        title,
        body: `**What we need:** ${need}`,
        action: null,
        check: null,
        request: { teamId: team.id, kind, need, why: "The refunds work can't be planned until it knows.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null },
        filedBy: { creator: "agent", sessionId: null },
        forTodos: [work.ref],
      })
    ).hold;
  const day = 86_400_000;
  const split = await file("Can one refund be split across two cards?", "Whether a refund can go back to two cards, when the order was paid with two.");
  await file("Which refund API version stays supported after March?", "Whether v2 of the refund API keeps taking card refunds after March.");
  const webhook = await file("Allow the staging callback on the refund webhook", "The staging callback URL allowed on the refund webhook.", "have_done");
  await store.recordEvents(team, [{ kind: "raise", requestId: split.id, at: new Date(Date.now() - 2 * day).toISOString(), how: "meeting" }], null);
  const words = "Allowed on the webhook since yesterday.";
  await store.recordEvents(team, [{ kind: "answer", requestId: webhook.id, at: new Date(Date.now() - day).toISOString(), how: "teams", words, saidBy: "Dev Patel", fullness: "full", corrects: null }], null);
  await store.setTodoState(null, webhook.id, "closed", "done", "user", null);
  await store.setRequestClosed(webhook.id, { how: "answered", reason: `Dev Patel, on Teams: ${words}`, at: new Date().toISOString() });
}
