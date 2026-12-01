import { describe, expect, it, vi } from "vitest";

// A release the train dropped from its cell's Zot (AFK-7309) is refused at once, before anything is written.
vi.mock("./store/bound/release-builds", () => ({
  getReleaseBuild: async () => ({ id: "b1", productId: "afk", sha: "0123456789abcdef0123456789abcdef01234567", cellId: "cell", state: "built", images: {}, chart: null, output: null, createdAt: "2026-11-16T09:00:00.000Z", endedAt: "2026-11-16T09:06:00.000Z", deployCommit: null, deliveryId: null, droppedAt: "2026-11-16T09:40:00.000Z" }),
  listReleaseBuilds: async () => [],
  prepareReleaseBuild: async () => {},
}));

describe("preparing a dropped release (AFK-7309)", () => {
  it("refuses it, naming the drop", async () => {
    const { prepareRelease } = await import("./release-train");
    await expect(prepareRelease("b1", { kind: "person", userId: "u" } as never)).rejects.toThrow(/afk 0123456's release was dropped from its cell's Zot at 2026-11-16T09:40:00.000Z, superseded, so it can't be prepared/);
  });
});
