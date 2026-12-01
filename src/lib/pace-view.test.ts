import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { setPace } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { recordSpend } from "@/lib/store/bound/spend";
import { invalidatePaceSpend } from "./pace-read";
import { paceView } from "./pace-view";

/*
 * AFK-3595: the pace holds against the last seven days' paced spend, split
 * between todos and overhead.
 */
describe("the pace's answer", () => {
  it("counts the seven days a session with no todo spent as overhead", async () => {
    const product = await createProduct(`Pace view ${Math.random()}`);
    await setPace(product.id, 20);
    const s = await createSession("product", product.id, "Explore");
    await recordSpend({ source: "session", costUsd: 6, sessionId: s.id, at: new Date().toISOString() });
    invalidatePaceSpend();
    const view = (await paceView(product.id, null))!;
    expect(view.sevenDays).toEqual({ todosUsd: 0, overheadUsd: 6 });
    expect(view.placed).toEqual([]);
  });
});
