/**
 * The e2e board's milestone placed below the epic that holds its needs
 * (AFK-8579), for `plan-proof-waiting.still.spec.ts`: the product
 * *Milestone below its epic*, whose epic is placed first with the
 * milestone's two needs, and whose milestone is placed second. A todo shows
 * under the highest placed item that holds it, so the milestone's row holds
 * only its own todo, read as a proof. A second epic below holds only a proof
 * that needs nothing open, which stays in Proving.
 *
 * Only e2e/seed.mts runs it, on the e2e check's own board.
 */
import type { openConnection } from "../src/lib/store";
import { storeOver } from "../src/lib/store";
import { BY_HUMAN, BY_PLATFORM } from "../src/lib/domain/todos";

export const BELOW_PRODUCT = "Milestone below its epic";
export const BELOW_MILESTONE = "Milestone: orders reach the warehouse";

const READ = { size: "S", landsCode: false, reason: null, model: "Sonnet" } as const;

export async function seedProofWaiting(connection: ReturnType<typeof openConnection>, clientId: string): Promise<{ productId: string; firstNeed: string }> {
  const store = storeOver(connection);
  const product = await store.createProduct(BELOW_PRODUCT, { clientId, ask: "Holds a milestone placed below the epic that holds its needs (AFK-8579).", todoPrefix: "MBE" });
  const epic = await store.createEpic({ productId: product.id, title: "The warehouse feed" });
  const needs = [];
  for (const title of ["Orders are sent to the warehouse's API", "A refused order is retried"]) {
    const t = await store.createTodo(product.id, title, BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await store.setTodoReading(t.id, { kind: "feature", ...READ });
    // Dated, so no sweep starts them on this board and the row stays as seeded.
    await store.setTodoSurfacesOn(BY_PLATFORM, t.id, "2099-01-01");
    needs.push(t);
  }
  const milestone = await store.createTodo(product.id, BELOW_MILESTONE, BY_HUMAN);
  await store.setTodoReading(milestone.id, { kind: "proof", ...READ });
  for (const n of needs) await store.addTodoNeed(BY_PLATFORM, milestone.id, n.id);
  await store.setMilestone(BY_PLATFORM, milestone.id, true);

  const proving = await store.createEpic({ productId: product.id, title: "The order form's launch" });
  const proof = await store.createTodo(product.id, "The order form is used for a week", BY_HUMAN);
  await store.setTodoEpic(BY_PLATFORM, proof.id, proving.id);
  await store.setTodoReading(proof.id, { kind: "proof", ...READ });
  await store.setTodoSurfacesOn(BY_PLATFORM, proof.id, "2099-01-01");

  await store.placeRow(BY_PLATFORM, product.id, `epic:${epic.id}`, "end");
  await store.placeRow(BY_PLATFORM, product.id, `milestone:${milestone.id}`, "end");
  await store.placeRow(BY_PLATFORM, product.id, `epic:${proving.id}`, "end");
  return { productId: product.id, firstNeed: needs[0].ref };
}
