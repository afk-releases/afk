// AFK-790. A session Needs you lists is the Inbox's to count: Explorations'
// count leaves it out, so nothing is counted twice.

import { describe, expect, it, vi } from "vitest";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { countExplorationsWaiting } from "./explorations-waiting";
import { liveSessions } from "./live-sessions";

describe("countExplorationsWaiting", () => {
  it("counts an exploration waiting on your turn, and leaves out one the Inbox lists", async () => {
    const product = await createProduct("Counted once");
    const [a, b] = await Promise.all([
      createSession("product", product.id, "First exploration"),
      createSession("product", product.id, "Second exploration"),
    ]);
    const waiting = (id: string) => ({ id, status: "idle", statusSince: new Date().toISOString(), rest: null, userTurn: true });
    const listLive = vi.spyOn(liveSessions, "listLive").mockReturnValue([waiting(a.id), waiting(b.id)] as never);
    try {
      expect(await countExplorationsWaiting()).toBe(2);
      expect(await countExplorationsWaiting(new Set([a.id]))).toBe(1);
    } finally {
      listLive.mockRestore();
    }
  });
});
