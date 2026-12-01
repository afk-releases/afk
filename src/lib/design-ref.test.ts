import { describe, expect, it } from "vitest";
import { parseDesignLink } from "./design-ref";

const id = "e57b6e6b-8be4-48e1-a534-8745e741b647";

describe("design: links (AFK-846)", () => {
  it("reads the latest, a pinned version and a board", () => {
    expect(parseDesignLink(`design:${id}`)).toEqual({ id });
    expect(parseDesignLink(`design:${id}@3`)).toEqual({ id, version: 3 });
    expect(parseDesignLink(`design:${id}@2#screens/phone%20one.html`)).toEqual({ id, version: 2, board: "screens/phone one.html" });
    expect(parseDesignLink(`design:${id.toUpperCase()}#a.html`)).toEqual({ id, board: "a.html" });
  });

  it("is not a design link without a design's id", () => {
    expect(parseDesignLink("design:nope")).toBeNull();
    expect(parseDesignLink(`doc:${id}`)).toBeNull();
    expect(parseDesignLink(null)).toBeNull();
  });
});
