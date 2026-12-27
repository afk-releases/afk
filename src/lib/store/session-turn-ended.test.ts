import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

/**
 * What the alert poll reads of an ended ops manager session to spare the
 * unclean-end recovery's wake (AFK-13281): when its last turn ended, and
 * whether any session went to `error` or lost its runner since a time.
 */
describe("lastTurnEnded and sessionFailedSince", () => {
  it("dates a session's last turn by its newest result, not by what was written after it", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct("Turns");
    const session = await store.createSession("product", product.id, "Ops", "ops_manager");
    expect(await store.lastTurnEnded(session.id)).toBeNull();

    await store.appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    const last = await store.appendSessionEvent(session.id, "sdk", { type: "result", subtype: "success" });
    await store.appendSessionEvent(session.id, "sdk", { type: "assistant", parent_tool_use_id: null, message: { content: [] } });
    await store.appendSessionEvent(session.id, "status", { status: "ended" });

    expect(await store.lastTurnEnded(session.id)).toBe(new Date(last.createdAt).toISOString());
  });

  it("reads an error or a lost runner at or after the time it is given, and nothing else", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const product = await store.createProduct("Failures");
    const session = await store.createSession("product", product.id, "Ops", "ops_manager");
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const before = new Date(Date.now() - 1_000).toISOString();

    await store.appendSessionEvent(session.id, "status", { status: "idle" });
    expect(await store.sessionFailedSince(later)).toBe(false);

    const lost = await store.appendSessionEvent(session.id, "runner_lost", { cause: "runner_died" });
    expect(await store.sessionFailedSince(before)).toBe(true);
    expect(await store.sessionFailedSince(new Date(lost.createdAt).toISOString())).toBe(true);
    expect(await store.sessionFailedSince(new Date(Date.parse(lost.createdAt) + 1).toISOString())).toBe(false);

    const errored = await store.appendSessionEvent(session.id, "error", { message: "boom" });
    expect(await store.sessionFailedSince(new Date(errored.createdAt).toISOString())).toBe(true);
  });
});
