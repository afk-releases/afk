import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assembleCatalogue, assembleCatalogues, overlayOf, withOverlays } from "./catalogue-overlay";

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

  it("refuses a whole no overlay assembles to, such as one that reorders a shared tool", () => {
    expect(() => overlayOf(list(a, b), list(b, a), "reordered")).toThrow(/reordered: its catalogue isn't the shared one/);
  });

  it("drops the shared tools a whole leaves out, as a control on main's world is served none of a tool its change adds (AFK-14642)", () => {
    const shared = list(a, b, c);
    const whole = list(a, { name: "c", description: "C, as the case's seat is served it" });
    const overlay = overlayOf(shared, whole, "control");
    expect(JSON.parse(overlay)).toEqual({ tools: [{ name: "c", description: "C, as the case's seat is served it" }], drop: ["b"] });
    expect(assembleCatalogue(shared, overlay)).toBe(whole);
  });

  it("puts each case's overlay in place of its whole catalogue, and hands the wholes back apart", () => {
    const shared = list(a, b);
    const whole = list(a, b, c);
    const { suite: files, catalogues: wholes } = withOverlays(new Map([["mocks/harness/_tools.json", shared], ["one/mocks/harness/_tools.json", whole], ["one/case.yaml", "x\n"]]));
    expect([...files.keys()].sort()).toEqual(["mocks/harness/_tools.json", "one/case.yaml", "one/tools-overlay.json"]);
    expect(wholes).toEqual(new Map([["one/mocks/harness/_tools.json", whole]]));
  });

  it("assembles each case's whole on disk, deletes a stale one where no overlay stands, and leaves the shared one alone", () => {
    const root = mkdtempSync(join(tmpdir(), "afk-overlay-"));
    try {
      const put = (path: string, text: string) => {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), text);
      };
      const shared = list(a, b);
      put("mocks/harness/_tools.json", shared);
      put("with/tools-overlay.json", list(c));
      put("with/case.yaml", "x\n");
      put("stale/mocks/harness/_tools.json", list(a));
      put("stale/case.yaml", "x\n");
      expect(assembleCatalogues(root)).toEqual(["with"]);
      expect(readFileSync(join(root, "with/mocks/harness/_tools.json"), "utf8")).toBe(list(a, b, c));
      expect(existsSync(join(root, "stale/mocks/harness/_tools.json"))).toBe(false);
      expect(readFileSync(join(root, "mocks/harness/_tools.json"), "utf8")).toBe(shared);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
