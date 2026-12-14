import { describe, expect, it } from "vitest";
import { bodyAsFiled, promptFor, readAnswer, readKind, readLands, readSize, RUBRIC } from "./todo-kind";

/**
 * The seam where a model's free text becomes a value in a column. Everything
 * else in `todo-kind.ts` is a process spawn; this is the part that can be
 * wrong quietly, so it is the part with tests.
 *
 * The prompt asks for a line of reasoning and then a declared answer, and the
 * reasoning is the whole reason a naive "first kind mentioned" read fails:
 * the model spends that line naming the kinds it is ruling *out*.
 */
describe("reading a kind out of what the model said", () => {
  it("takes the declared line, not the first word it recognises", () => {
    expect(
      readKind("It is not a feature and not debt — the tab exists and loses your place.\n\nKIND: defect\nSIZE: S\nLANDS: yes"),
    ).toBe("defect");
  });

  it("survives the flourishes a model adds to a format it was given", () => {
    expect(readKind("kind: Proof")).toBe("proof");
    expect(readKind("**KIND:** research")).toBe("research");
    expect(readKind("KIND: feature.")).toBe("feature");
  });

  /* The fallback is the *last* kind named: a reply that lost its prefix still ends on its conclusion. */
  it("falls back to the answer a reply ended on when the prefix is missing", () => {
    expect(readKind("Not research, and not a feature. This one is a defect.")).toBe("defect");
  });

  it("says nothing when the model said nothing usable", () => {
    expect(readKind("")).toBeNull();
    expect(readKind("I'm not able to help with that.")).toBeNull();
    expect(readKind("KIND: urgent")).toBeNull();
  });
});

describe("reading a size and whether it lands a change (AFK-3404)", () => {
  it("takes each from its declared line, XL included", () => {
    const said = "A new endpoint and its page.\nKIND: feature\nSIZE: XL\nLANDS: yes";
    expect(readSize(said)).toBe("XL");
    expect(readLands(said)).toBe(true);
    expect(readSize("SIZE: **m**")).toBe("M");
    expect(readLands("LANDS: No")).toBe(false);
  });

  it("says nothing where a line is missing or holds something else", () => {
    expect(readSize("KIND: feature")).toBeNull();
    expect(readSize("SIZE: huge")).toBeNull();
    expect(readLands("LANDS: maybe")).toBeNull();
  });
});

/**
 * The reason is kept because it was produced anyway, and because it is what
 * the todo page's kind pill says afk read the todo as.
 */
describe("keeping the line the model gave for its answers", () => {
  it("keeps everything before the verdict, as one line, beside all three answers", () => {
    expect(readAnswer("The tab exists and loses your place on refresh.\n\nKIND: defect\nSIZE: S\nLANDS: yes")).toEqual({
      kind: "defect",
      size: "S",
      landsCode: true,
      reason: "The tab exists and loses your place on refresh.",
      model: "Sonnet",
    });
  });

  it("strips the decoration a model puts round a first line", () => {
    expect(readAnswer("**Reason:** nothing is misbehaving.\nKIND: debt")!.reason).toBe("Reason: nothing is misbehaving.");
  });

  it("says nothing rather than nothing-in-quotes, and keeps a kind without a size", () => {
    expect(readAnswer("KIND: research")).toEqual({ kind: "research", size: null, landsCode: null, reason: null, model: "Sonnet" });
  });

  it("has no answer at all when there is no kind in it", () => {
    expect(readAnswer("I'm not able to help with that.")).toBeNull();
  });

  it("caps a model that will not stop talking", () => {
    const answer = readAnswer(`${"why ".repeat(400)}KIND: feature`);
    expect(answer!.reason!.length).toBeLessThanOrEqual(400);
    expect(answer!.kind).toBe("feature");
  });
});

describe("what the reader is shown (AFK-3403's prompt)", () => {
  it("asks for the five kinds, a size and lands, in that order of final lines", () => {
    expect(RUBRIC).toContain("KIND: <feature, defect, debt, proof or research>\nSIZE: <S, M, L or XL>\nLANDS: <yes or no>");
  });

  it("reads a live check of landed work as proof, whatever verb opens the title, and research as proving nothing landed (AFK-14044)", () => {
    expect(RUBRIC).toContain("- proof: the whole deliverable is checking, reading back or proving work that landed under another todo, whatever verb the title opens with.");
    expect(RUBRIC).toContain("- research: a spike, an eval, a measurement or a decision that proves no work landed under another todo.");
  });

  it("shows the product and the todo, cut at 6,000 characters, with no question after it", () => {
    const shown = promptFor({ title: "A title", body: "x".repeat(7000) }, { name: "afk", ask: "  Ship it.  " });
    expect(shown.startsWith("Product: afk\nWhat that product is for: Ship it.\n\nTodo: A title\n\n")).toBe(true);
    expect(shown.endsWith(`${"x".repeat(6000)}\n…(truncated)`)).toBe(true);
  });
});

describe("a closed todo's body as filed, where its filer's call is gone (AFK-3404)", () => {
  it("cuts the body at the first dated line added after it was filed", () => {
    const body = [
      "**What.** The board records errors.",
      "Filed by AFK-1 on Laurence's word, 26 Oct 2026. Not a dated lead: it opens with words.",
      "**Readiness checked** by the ops manager, 2026-10-27 09:00 UTC: it needs nothing.",
      "*28 Oct 2026, AFK-2:* a later note.",
    ].join("\n\n");
    expect(bodyAsFiled(body)).toBe(
      "**What.** The board records errors.\n\nFiled by AFK-1 on Laurence's word, 26 Oct 2026. Not a dated lead: it opens with words.",
    );
  });

  it("cuts at a session's dated amendment, and keeps a body with none whole", () => {
    expect(bodyAsFiled("Do the thing.\n\n**Added by AFK-2458, 25 Oct 2026: replay here.**")).toBe("Do the thing.");
    expect(bodyAsFiled("Do the thing.\n\n- one\n- two")).toBe("Do the thing.\n\n- one\n- two");
  });
});

/*
 * The model is recorded per answer rather than read from whatever is
 * configured now, because the tier has already changed once during AFK-69 and
 * a provenance line that renamed every historical answer would misreport the
 * board.
 */
describe("naming the model that answered", () => {
  it("titles a catalogue alias for a reader", () => {
    expect(readAnswer("KIND: defect", "sonnet")!.model).toBe("Sonnet");
    expect(readAnswer("KIND: defect", "haiku")!.model).toBe("Haiku");
  });

  it("leaves a full wire id alone — there is nothing to shorten it to", () => {
    expect(readAnswer("KIND: defect", "claude-haiku-4-5-20251001")!.model).toBe(
      "claude-haiku-4-5-20251001",
    );
  });
});
