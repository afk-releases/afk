import { describe, expect, it } from "vitest";
import {
  EPIC_COLOURS,
  countColours,
  epicColourByRef,
  isEpicColour,
  pickEpicColour,
  type EpicColour,
} from "./epic-colour";

describe("pickEpicColour", () => {
  it("takes the first in ring order when nothing is worn", () => {
    expect(pickEpicColour({ product: {}, all: {} })).toBe("red");
  });

  it("takes the colour fewest of the product's live epics wear", () => {
    expect(pickEpicColour({ product: { red: 1, petrol: 1 }, all: {} })).toBe("yellow");
  });

  it("breaks a product tie on the fewest worn across every product", () => {
    // Red and petrol are worn here; of the ten tied at none, yellow and
    // indigo are busy elsewhere, so green is the least worn overall.
    expect(
      pickEpicColour({
        product: { red: 1, petrol: 1 },
        all: { red: 3, petrol: 2, yellow: 2, indigo: 1 },
      }),
    ).toBe("green");
  });

  it("breaks a further tie on ring order", () => {
    // Every colour worn once everywhere: the product's own count decides
    // nothing past red, and the first of the rest in the ring wins.
    const once = countColours(EPIC_COLOURS);
    expect(pickEpicColour({ product: { red: 1 }, all: once })).toBe("petrol");
  });

  it("puts the product's count ahead of the overall count", () => {
    // Blue is the least worn overall but this product already has it.
    const all = countColours(EPIC_COLOURS.filter((c) => c !== "blue"));
    expect(pickEpicColour({ product: { blue: 1 }, all })).toBe("red");
  });

  it("comes round again past twelve, fewest first", () => {
    const product = countColours(EPIC_COLOURS);
    product.red = 2;
    expect(pickEpicColour({ product, all: product })).toBe("petrol");
  });

  it("keeps a run of new epics on one product all distinct up to twelve", () => {
    const worn: EpicColour[] = [];
    for (let i = 0; i < 12; i++) {
      worn.push(pickEpicColour({ product: countColours(worn), all: countColours(worn) }));
    }
    expect(worn).toEqual([...EPIC_COLOURS]);
  });
});

describe("epicColourByRef", () => {
  it("is the ring by the ref's number mod 12", () => {
    expect(epicColourByRef("AFK-12")).toBe("red");
    expect(epicColourByRef("AFK-13")).toBe("petrol");
    expect(epicColourByRef("SHOP-23")).toBe("purple");
    expect(epicColourByRef("weird")).toBe("red");
  });
});

describe("isEpicColour", () => {
  it("is exactly the ring's names", () => {
    expect(EPIC_COLOURS.every(isEpicColour)).toBe(true);
    expect(isEpicColour("peach")).toBe(false);
    expect(isEpicColour("mauve")).toBe(false);
    expect(isEpicColour("Red")).toBe(false);
    expect(isEpicColour(3)).toBe(false);
  });
});
