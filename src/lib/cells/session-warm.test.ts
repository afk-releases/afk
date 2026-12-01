import { afterEach, describe, expect, it } from "vitest";
import { admit, reportSessions, released, sizeFor, SESSION_SIZES, warmPlan, warmPoolFor, warmPoolSize, warmReady, GiB } from "./sessions.fixture";

/**
 * Sessions in cells (AFK-639), off-cluster: a cell's warm pools (AFK-966).
 * The agent's side is `cell-agent/agent.test.ts`, and the mocks and values
 * these files share are `sessions.fixture.ts`, imported first.
 */

describe("warm pools (AFK-966)", () => {
  const talk = SESSION_SIZES.conversation.memoryBytes;
  const doBytes = SESSION_SIZES.do.memoryBytes;
  const devsquad = { memoryBytes: 9 * GiB, reserveBytes: 4.5 * GiB };
  const placement = (id: string, job: "do" | "explore", clientId = "client") => ({
    sessionId: id,
    cellId: "w1",
    cellName: "Dev Squad's cell",
    clientId,
    clientSlug: clientId,
    productId: "p",
    productSlug: "afk",
    job,
    size: sizeFor(job, "afk"),
    warm: warmPoolFor(job, "afk"),
  });

  afterEach(() => {
    for (const id of ["d1", "d2", "e1", "e2"]) released(id);
  });

  it("are one per client at the conversation size, a product's own only where its size is, and none for a Do", () => {
    expect(warmPoolFor("explore", "afk")).toBe("warm-conversation");
    expect(warmPoolFor("product_manager", null)).toBe("warm-conversation");
    expect(warmPoolFor("ux", "acme-shop")).toBe("warm-conversation-acme-shop");
    expect(warmPoolFor("do", "afk")).toBeNull();
    expect(warmPoolSize("warm-conversation")).toEqual(SESSION_SIZES.conversation);
    expect(warmPoolSize("warm-conversation-acme-shop").memoryBytes).toBe(3 * GiB);
  });

  it("are ordered one per pool inside the reserve and what the cell's sessions leave of its budget", () => {
    const pools = ["a", "b", "c"].map((clientId) => ({ clientId, pool: "warm-conversation" }));
    // One Do running: a warm pod for each of three clients still fits in a 4.5 GiB reserve.
    expect(warmPlan(devsquad, doBytes, pools).map((w) => w.replicas)).toEqual([1, 1, 1]);
    // Two conversations beside it as well: only one warm pod is left room.
    expect(warmPlan(devsquad, doBytes + 2 * talk, pools).map((w) => w.replicas)).toEqual([1, 0, 0]);
    // A 3 GiB pool takes room a 1.5 GiB one after it can still use.
    expect(warmPlan(devsquad, doBytes, [{ clientId: "a", pool: "warm-conversation-acme-shop" }, ...pools]).map((w) => w.replicas)).toEqual([1, 1, 0, 0]);
  });

  it("start a conversation from a ready warm pod at once, however full the budget, and only one per pod", async () => {
    reportSessions("w1", {
      budget: devsquad,
      server: "",
      sandboxes: [
        { session: "d1", job: "do", mode: "Running" as const, memoryBytes: doBytes },
        { session: "x1", job: "explore", mode: "Running", memoryBytes: talk },
        { session: "x2", job: "explore", mode: "Running", memoryBytes: talk },
      ],
      warm: [{ clientId: "client", pool: "warm-conversation", ready: 1, total: 1 }],
    });
    expect(await admit(placement("e1", "explore"), undefined, 1_000)).toBe("warm");
    // Its pod is claimed: a second conversation starts cold.
    expect(warmReady(placement("e2", "explore"))).toBe(false);
    expect(await admit(placement("e2", "explore"), undefined, 50)).toBe("cold");
    // Another client's conversation has no pod of its own here.
    expect(warmReady(placement("e2", "explore", "other"))).toBe(false);
  });

  it("never keep a cell's first Do out", async () => {
    reportSessions("w1", { budget: devsquad, server: "", sandboxes: [], warm: [{ clientId: "client", pool: "warm-conversation", ready: 3, total: 3 }] });
    expect(await admit(placement("d1", "do"), undefined, 1_000)).toBe("cold");
    // A conversation still claims one beside it.
    expect(await admit(placement("e1", "explore"), undefined, 1_000)).toBe("warm");
  });
});
