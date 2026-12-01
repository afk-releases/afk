import { describe, expect, it, vi } from "vitest";

vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  getCell: async (id: string) => ({ id }),
  forgetCell: async () => true,
  addCell: async () => {},
}));
vi.mock("../dial-out/identity", () => ({ stillJoined: () => true }));
vi.mock("./tokens", () => ({ forgetCellToken: () => {}, cellOfToken: () => null, cellToken: () => "", readJoinToken: () => ({ refused: "" }) }));

const { forgetIdentity } = await import("./joining");
const { cellsForgotten, heldInCell, heldLinks, rememberCell } = await import("../runner-auth");

describe("forgetting a cell's identity (AFK-2960)", () => {
  it("voids every held runner's verified cell, so its next hello asks the store", async () => {
    const links = heldLinks<{ token: string }>();
    links.set("s1", { token: "held" });
    try {
      rememberCell("s1", "held", "afkcell.c1", cellsForgotten());
      expect(heldInCell("s1", "held", "afkcell.c1")).toBe(true);
      expect(await forgetIdentity("c1")).toBe(true);
      expect(heldInCell("s1", "held", "afkcell.c1")).toBe(false);
    } finally {
      links.delete("s1");
    }
  });
});
