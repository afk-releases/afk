import { describe, expect, it } from "vitest";
import { readKind } from "./question-kind";

/**
 * The seam where a model's free text becomes a value on a route — the rest of
 * this module is a process spawn, same as `todo-kind.ts`'s, and that file's
 * own tests explain why only this part is worth testing in process.
 */
describe("reading a question kind out of what the model said", () => {
  it("takes the declared line", () => {
    expect(
      readKind(
        "It asks how the empty state should look, which is a screen decision.\n\nKIND: ux",
      ),
    ).toBe("ux");
  });

  it("survives the flourishes a model adds to a format it was given", () => {
    expect(readKind("kind: Ops")).toBe("ops");
    expect(readKind("**KIND:** verification")).toBe("verification");
    expect(readKind("KIND: product.")).toBe("product");
  });

  it("falls back to the last kind named when the prefix is missing", () => {
    expect(readKind("Not ops, and not ux. This is a verification question.")).toBe("verification");
  });

  it("says nothing when the model said nothing usable", () => {
    expect(readKind("")).toBeNull();
    expect(readKind("I'm not able to help with that.")).toBeNull();
    expect(readKind("KIND: urgent")).toBeNull();
  });
});
