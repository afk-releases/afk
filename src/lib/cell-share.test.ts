import { describe, expect, it } from "vitest";
import { pickByShare, shareQueue } from "./cell-share";

describe("shareQueue (AFK-3255)", () => {
  // `pickByShare` over what is left, taken until nothing is: the sweep's and the schedule's loop before the queue.
  const byPicks = (items: { id: number; client: string }[], weights: Map<string, number>, starts: (id: number) => boolean) => {
    const left = [...items];
    const live = new Map<string, number>();
    const out: number[] = [];
    while (left.length > 0) {
      const next = pickByShare(left, (x) => x.client, live, weights)!;
      left.splice(left.indexOf(next), 1);
      out.push(next.id);
      if (starts(next.id)) live.set(next.client, (live.get(next.client) ?? 0) + 1);
    }
    return out;
  };
  const byQueue = (items: { id: number; client: string }[], weights: Map<string, number>, starts: (id: number) => boolean) => {
    const queue = shareQueue(items, (x) => x.client, weights);
    const live = new Map<string, number>();
    const out: number[] = [];
    while (queue.size > 0) {
      const next = queue.take(live)!;
      out.push(next.id);
      if (starts(next.id)) live.set(next.client, (live.get(next.client) ?? 0) + 1);
    }
    return out;
  };

  it("takes what pickByShare picks, item for item, whatever starts between takes", () => {
    // A seeded walk, so the run is the same every time: clients a–e, weights 0–3, a start on two picks in three.
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 50; round++) {
      const clients = ["a", "b", "c", "d", "e"].slice(0, 1 + Math.floor(next() * 5));
      const weights = new Map(clients.filter(() => next() < 0.7).map((c) => [c, Math.floor(next() * 4)]));
      const items = Array.from({ length: Math.floor(next() * 40) }, (_, id) => ({ id, client: clients[Math.floor(next() * clients.length)] }));
      const starts = new Set(items.filter(() => next() < 0.66).map((x) => x.id));
      expect(byQueue(items, weights, (id) => starts.has(id))).toEqual(byPicks(items, weights, (id) => starts.has(id)));
    }
  });

  it("gives a tie to the client whose next item comes first, and has nothing once empty", () => {
    const items = [{ id: 0, client: "b" }, { id: 1, client: "a" }, { id: 2, client: "b" }];
    const queue = shareQueue(items, (x) => x.client, new Map());
    const live = new Map<string, number>();
    expect(queue.take(live)!.id).toBe(0);
    // b's next is 2, a's is 1: a tie on share goes to a.
    expect(queue.take(live)!.id).toBe(1);
    expect(queue.take(live)!.id).toBe(2);
    expect(queue.size).toBe(0);
    expect(queue.take(live)).toBeNull();
  });
});
