import { describe, expect, it } from "vitest";
import { claimJourneyReplays, claimRoundReplay, replaysUnderWay } from "@/lib/store/bound/journey-replay-queue";
import { endJourneyReplay } from "@/lib/store/bound/journey-replays";
import { addJourney } from "@/lib/store/bound/journeys";
import { createProduct } from "@/lib/store/bound/products";

/**
 * The replays' claims (AFK-8989): a product's replays against a copy are
 * asked a set at a time, and a staging round's attempts one at a time on
 * each staging place, neither holding the other.
 */

const SHA = (c: string) => c.repeat(40);

async function world() {
  const product = (await createProduct(`replays ${Math.random().toString(36).slice(2)}`))!;
  const pays = await addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  const tips = await addJourney({ productId: product.id, title: "A guest tips", roles: ["Guest"], why: "Thanks." });
  const attempt = (journeyId: string, place: string, target: string, attempt = 1) => ({ journeyId, repoName: "app", sha: SHA("b"), place, target, round: 1, attempt });
  return { product, pays, tips, attempt };
}

describe("the replays' claims (AFK-8989)", () => {
  it("asks a copy's set of every journey at once, and the next set only once it has ended", async () => {
    const w = await world();
    const set = (sha: string) => [w.pays, w.tips].map((j) => ({ journeyId: j.id, repoName: "app", sha, place: "a copy" }));
    expect(await claimJourneyReplays(w.product.id, set(SHA("a")))).toEqual([w.pays.id, w.tips.id]);
    expect(await claimJourneyReplays(w.product.id, set(SHA("c")))).toEqual([]);
    for (const r of await replaysUnderWay(w.product.id)) await endJourneyReplay(r.id, { state: "passed" });
    expect(await claimJourneyReplays(w.product.id, set(SHA("c")))).toEqual([w.pays.id, w.tips.id]);
  });

  it("holds a staging attempt only behind another on the same place, never behind a copy's replays", async () => {
    const w = await world();
    expect(await claimJourneyReplays(w.product.id, [{ journeyId: w.pays.id, repoName: "app", sha: SHA("a"), place: "a copy" }])).toEqual([w.pays.id]);
    expect(await claimRoundReplay(w.product.id, w.attempt(w.pays.id, "Acme's staging", "stg"))).toBe(true);
    // A second attempt on the same place waits; one on another place doesn't.
    expect(await claimRoundReplay(w.product.id, w.attempt(w.tips.id, "Acme's staging", "stg"))).toBe(false);
    expect(await claimRoundReplay(w.product.id, w.attempt(w.tips.id, "Globex's staging", "stg-globex"))).toBe(true);
    // Nor does a running attempt hold a copy's next set back.
    for (const r of (await replaysUnderWay(w.product.id)).filter((x) => x.target === null)) await endJourneyReplay(r.id, { state: "passed" });
    expect(await claimJourneyReplays(w.product.id, [{ journeyId: w.tips.id, repoName: "app", sha: SHA("c"), place: "a copy" }])).toEqual([w.tips.id]);
  });
});
