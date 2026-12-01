import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { firstTurnMissed, missedWords, startFailure } from "./first-turn";

/* AFK-1349, AFK-5298: whether a session reached its first turn, read once off its events. */

let n = 0;

describe("startFailure", () => {
  it("reads a start that failed off a session's events, and one that came up as not (AFK-1349)", () => {
    const ev = (type: string, payload: object) => ({ seq: ++n, sessionId: "s", type, payload, createdAt: "2026-10-18T09:44:00.000Z" });
    const init = ev("sdk", { type: "system", subtype: "init" });
    expect(startFailure([ev("status", { status: "starting" }), ev("sdk", { type: "result", is_error: true, num_turns: 0, errors: ["No conversation found"] })])).toBe("No conversation found");
    expect(startFailure([ev("error", { message: "token unreadable" })])).toBe("token unreadable");
    expect(startFailure([ev("status", { status: "starting" }), ev("status", { status: "ended" })])).toBe("it ended before its first turn");
    expect(startFailure([init, ev("sdk", { type: "result", is_error: true, num_turns: 0 }), ev("status", { status: "ended" })])).toBeNull();
    expect(startFailure([ev("status", { status: "starting" })])).toBeNull();
    // An API error mid-turn is not a failed start.
    expect(startFailure([ev("sdk", { type: "assistant" }), ev("error", { message: "overloaded" })])).toBeNull();
  });
});

describe("firstTurnMissed", () => {
  async function aSession() {
    const product = await createProduct(`First turn ${++n} ${Math.random()}`);
    const s = await createSession("product", product.id, "Verify", "verify");
    await appendSessionEvent(s.id, "status", { status: "starting" });
    await appendSessionEvent(s.id, "cell_waiting", { line: "waiting for Acme's cell's gateway to carry this session's route" });
    await appendSessionEvent(s.id, "cell_start", { warm: false });
    await appendSessionEvent(s.id, "cell_waiting", { line: "waiting for a node in Acme's cell" });
    return s;
  }

  it("reads a restart's cut before the first turn, with the cell's last waiting line", async () => {
    const s = await aSession();
    await appendSessionEvent(s.id, "error", { message: "the platform restarted before this turn finished" });
    const missed = await firstTurnMissed(s.id);
    expect(missed).toEqual({ why: "the platform restarted before this turn finished", at: expect.any(String), waiting: "waiting for a node in Acme's cell" });
    expect(await missedWords(missed!)).toBe("the platform restarted before this turn finished, while waiting for a node in Acme's cell");
  });

  describe("a start that failed where no wait stood (AFK-9300)", () => {
    const silent = "its runner in Acme's cell did not say hello within 20 min";
    const waited = `it waited 1 minute for room in Acme's cell, then ${silent}`;

    it("takes no waiting line after a flagged failure, whether the last line was the cell's room wait or afk's own queue", async () => {
      for (const line of ["waiting for room in Acme's cell", "waiting for room in Acme's cell, 2 ahead"]) {
        const s = await aSession();
        await appendSessionEvent(s.id, "cell_waiting", { line });
        await appendSessionEvent(s.id, "error", { message: waited, noWait: true });
        const missed = await firstTurnMissed(s.id);
        expect(missed).toEqual({ why: waited, at: expect.any(String), waiting: null });
        expect(await missedWords(missed!)).toBe(waited);
      }
    });

    it("keeps the cell's waiting line after a failure without the flag, as a wait still standing", async () => {
      const s = await aSession();
      await appendSessionEvent(s.id, "cell_waiting", { line: "waiting for room in Acme's cell" });
      await appendSessionEvent(s.id, "error", { message: silent });
      expect(await missedWords((await firstTurnMissed(s.id))!)).toBe(`${silent}, while waiting for room in Acme's cell`);
    });
  });

  it("reads nothing missed of a session that reached its first turn and later died", async () => {
    const s = await aSession();
    await appendSessionEvent(s.id, "sdk", { type: "system", subtype: "init" });
    await appendSessionEvent(s.id, "error", { message: "its runner died" });
    expect(await firstTurnMissed(s.id)).toBeNull();
  });

  it("reads nothing missed of a start a person ended before its first turn (AFK-5298's F1)", async () => {
    const s = await aSession();
    await appendSessionEvent(s.id, "session_ended", { by: "you" });
    await appendSessionEvent(s.id, "status", { status: "ended" });
    expect(await firstTurnMissed(s.id)).toBeNull();
  });

  it("reads nothing missed of a start still under way", async () => {
    expect(await firstTurnMissed((await aSession()).id)).toBeNull();
  });
});
