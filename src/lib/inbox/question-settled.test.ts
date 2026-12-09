// AFK-13479. How a withdrawn question reads as settled, and which
// withdrawals were its asker's own, from the reason it was taken back with.

import { describe, expect, it } from "vitest";
import { askerWithdrew, questionSettled } from "./questions";

const at = "2026-12-04T13:45:52.000Z";
const withdrawn = (withdrawnReason: string | null) => ({ answeredAt: null, labels: null, typed: null, withdrawnAt: at, withdrawnReason });

describe("questionSettled and askerWithdrew", () => {
  it.each([
    [null, { how: "Withdrawn", at, then: "" }, false],
    ["it assumed the answer was Yes", { how: "Dropped", at: null, then: ": it assumed the answer was Yes" }, false],
    ["its todo closed", { how: "The todo closed", at, then: "" }, false],
    ["the user ended the session that asked it", { how: "Withdrawn when the session was ended", at, then: "" }, false],
    ["the session that asked it is gone", { how: "Withdrawn", at, then: ": the session is gone" }, false],
    ["asking again with the price", { how: "Withdrawn by the Do", at, then: ": asking again with the price" }, true],
    ["constructor", { how: "Withdrawn by the Do", at, then: ": constructor" }, true],
  ])("reads %j as its row says it, and as its asker's own or not", (reason, settled, own) => {
    expect(questionSettled(withdrawn(reason), true)).toEqual(settled);
    expect(askerWithdrew(withdrawn(reason))).toBe(own);
  });

  it("names the asker rather than a Do, and takes an answered question as no withdrawal", () => {
    expect(questionSettled(withdrawn("reworded"), false).how).toBe("Withdrawn by the asker");
    expect(askerWithdrew({ ...withdrawn("reworded"), answeredAt: at })).toBe(false);
  });
});
