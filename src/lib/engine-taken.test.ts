import { describe, expect, it } from "vitest";
import { helloReceived, inputUuid, RECEIVED_CAP, replayUuid, takenFrame, TakenLedger, takenUuid } from "./engine-taken";

/**
 * The runner's half of heard (AFK-10649): what it received with a uuid,
 * each framed once as its engine takes it, and named in its hellos until a
 * server has acknowledged storing the frame.
 */
const A = "6f1d2c1e-8f0a-4d7e-9b51-0c2f6a8e1d37";
const B = "0b9e7a2d-3c44-4f5a-8a61-7d2e9c0f4b18";
const message = (uuid?: string) => ({ type: "user", message: { role: "user", content: "words" }, parent_tool_use_id: null, ...(uuid ? { uuid } : {}) });

describe("the runner's ledger of what it received", () => {
  it("names a received message until its frame is acknowledged, and frames it once", () => {
    const ledger = new TakenLedger();
    ledger.receive(message(A));
    ledger.receive(message(B));
    ledger.receive(message());
    expect(ledger.received(0)).toEqual([A, B]);
    expect(ledger.take(A)).toBe(true);
    // A repeated replay of one uuid is dropped.
    expect(ledger.take(A)).toBe(false);
    ledger.framed(A, 12);
    expect(ledger.received(11)).toEqual([A, B]);
    expect(ledger.received(12)).toEqual([B]);
    // Acknowledged and gone, a later replay of it is dropped too.
    expect(ledger.take(A)).toBe(false);
  });

  it("frames nothing it never received with a uuid", () => {
    const ledger = new TakenLedger();
    expect(ledger.take(A)).toBe(false);
    ledger.receive(message("not-a-uuid"));
    expect(ledger.received(0)).toEqual([]);
  });

  it("keeps the newest past the cap", () => {
    const ledger = new TakenLedger();
    const uuids = Array.from({ length: RECEIVED_CAP + 5 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    for (const u of uuids) ledger.receive(message(u));
    expect(ledger.received(0)).toEqual(uuids.slice(5));
  });
});

describe("the frame and the words it reads", () => {
  it("turns Claude Code's replay into a frame by its uuid, and reads nothing else as one", () => {
    expect(replayUuid({ type: "user", isReplay: true, uuid: A, message: { content: "words" } })).toBe(A);
    expect(replayUuid({ type: "user", uuid: A, message: { content: [] } })).toBeNull();
    expect(takenUuid(takenFrame(A))).toBe(A);
    expect(takenFrame(A)).toEqual({ type: "system", subtype: "afk_taken", uuid: A });
    expect(takenUuid({ type: "system", subtype: "status", status: "requesting" })).toBeNull();
    expect(inputUuid(message(A))).toBe(A);
    expect(inputUuid(message())).toBeNull();
  });

  it("reads a hello's list with a pattern and a bound, and none from a runner from before", () => {
    expect(helloReceived(undefined)).toBeNull();
    expect(helloReceived([A, 7, "x", B])).toEqual([A, B]);
    expect(helloReceived(Array.from({ length: RECEIVED_CAP * 2 }, () => A))).toHaveLength(RECEIVED_CAP);
  });
});
