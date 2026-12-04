import { describe, expect, it } from "vitest";
import { assembleCatalogue, overlayOf, withOverlays } from "./catalogue-overlay";

const list = (...tools: { name: string; description: string }[]) => `${JSON.stringify({ tools }, null, 2)}\n`;
const a = { name: "a", description: "A" };
const b = { name: "b", description: "B" };
const c = { name: "c", description: "C" };

describe("a case's catalogue as an overlay on the shared one (AFK-12919)", () => {
  it("keeps only the tools a case swaps or adds, and assembles them back in place and at the end", () => {
    const shared = list(a, b);
    const whole = list(a, { name: "b", description: "B, as the case's seat is served it" }, c);
    const overlay = overlayOf(shared, whole, "case");
    expect(JSON.parse(overlay)).toEqual({ tools: [{ name: "b", description: "B, as the case's seat is served it" }, c] });
    expect(assembleCatalogue(shared, overlay)).toBe(whole);
  });

  it("refuses a whole no overlay assembles to, such as one that drops or reorders a shared tool", () => {
    expect(() => overlayOf(list(a, b), list(b, a), "reordered")).toThrow(/reordered: its catalogue isn't the shared one/);
    expect(() => overlayOf(list(a, b), list(a), "dropped")).toThrow(/dropped/);
  });

  it("puts each case's overlay in place of its whole catalogue, and hands the wholes back apart", () => {
    const shared = list(a, b);
    const whole = list(a, b, c);
    const { suite: files, catalogues: wholes } = withOverlays(new Map([["mocks/harness/_tools.json", shared], ["one/mocks/harness/_tools.json", whole], ["one/case.yaml", "x\n"]]));
    expect([...files.keys()].sort()).toEqual(["mocks/harness/_tools.json", "one/case.yaml", "one/tools-overlay.json"]);
    expect(wholes).toEqual(new Map([["one/mocks/harness/_tools.json", whole]]));
  });
});
