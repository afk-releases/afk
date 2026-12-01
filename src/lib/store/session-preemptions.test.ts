import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/** How often a session's pod was preempted (AFK-7449): what ranks a Do coming back in its cell. */
describe("a session's preemptions", () => {
  it("counts its pod ends for a preemption alone, and none where it has none", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const client = await store.createClient(`Acme ${Math.random()}`);
    const product = await store.createProduct(`Shop ${Math.random()}`, { clientId: client.id });
    const hit = await store.createSession("product", product.id, "hit");
    const never = await store.createSession("product", product.id, "never");
    const end = (reason: string) => ({ reason, at: new Date().toISOString(), limitBytes: null, message: null });
    await store.appendSessionEvent(hit.id, "pod_ended", end("preempted"));
    await store.appendSessionEvent(hit.id, "pod_ended", end("evicted"));
    await store.appendSessionEvent(hit.id, "cell_moved", { reason: "preempted" });
    await store.appendSessionEvent(hit.id, "pod_ended", end("preempted"));
    await store.appendSessionEvent(never.id, "pod_ended", end("node_lost"));
    expect(await store.sessionPreemptions(hit.id)).toBe(2);
    expect(await store.sessionPreemptions(never.id)).toBe(0);
  });
});
