import { describe, expect, it } from "vitest";

/**
 * A fixture with no stand-in id stops generation (AFK-328). Without the
 * refusal its id is written into every briefing as `undefined`, its `read_doc`
 * stand-in is filed under `doc-undefined.json`, and the staleness guard stays
 * green, since `undefined` regenerates byte for byte.
 *
 * Its own file, because it seeds a store with the fixture tables altered, and
 * the staleness guard in `eval-suite.test.ts` must seed them as they are.
 */
describe("a fixture without a stand-in id", () => {
  it("is refused rather than briefed as undefined", async () => {
    // The env contract at the top of `suite.ts`, as in `eval-suite.test.ts`.
    const world = await import("./eval-suite/world");
    process.env.AFK_HOME = world.FIXTURE_AFK_HOME;
    process.env.AFK_URL = world.FIXTURE_AFK_URL;
    const suite = await import("./eval-suite/suite");

    world.DOCS.push({ key: "unlisted", title: "How a change is verified", folder: "", content: "" });
    try {
      await expect(suite.evalSuiteFiles()).rejects.toThrow(/no stand-in id for document "unlisted"/);
    } finally {
      world.DOCS.pop();
    }
  });
});
