import { describe, expect, it } from "vitest";
import { CARD_GONE } from "@/components/QuestionCard";
import { GET as gate } from "@/app/api/gates/route";
import { refused } from "@/app/api/products/[id]/sittings/refusals";
import { STORED_CARD_LINE } from "./session-turn-ends";
import { WAIT_KINDS } from "./wait-kinds";

/*
 * AFK-7231: what afk shows a person names an item in their Inbox by its
 * label, never a card. The strings with no screen of their own to render
 * are read here; the rest are read where their screens are tested.
 */
const CARD = /\bcards?\b/i;

describe("what a person reads of an item waiting on them", () => {
  it("names no card in the waits on a person's answer", () => {
    for (const kind of ["card", "sitting"] as const) {
      const w = WAIT_KINDS[kind];
      expect(w.label({ kind } as never)).not.toMatch(CARD);
      expect(w.personsAct?.("AFK-809")).not.toMatch(CARD);
    }
    expect(STORED_CARD_LINE).not.toMatch(CARD);
  });

  it("names no card on a gone press", () => {
    expect(CARD_GONE).not.toMatch(CARD);
  });

  it("names no card in the errors a person can be shown", async () => {
    const missing = await gate(new Request("http://afk.test/api/gates?key=card:none"));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).not.toMatch(CARD);
    expect((await refused("not-an-answer").json()).error).not.toMatch(CARD);
  });
});
