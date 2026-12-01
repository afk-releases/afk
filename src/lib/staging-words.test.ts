import { describe, expect, it } from "vitest";
import { stagingStepLine } from "./staging-words";

/** Who a prepared release's staging step waits on, in Install now's pop-out and a press's refusal: the ops manager, or afk where afk prepared it (AFK-9441). */
describe("stagingStepLine", () => {
  const commit = "d24c01f".padEnd(40, "0");

  it("names the ops manager for its own or a person's prepare", () => {
    expect(stagingStepLine({ target: "stg-hub", commit, at: "woken" })).toBe(
      "Staging takes this release first: the ops manager delivers stg-hub at d24c01f, and Install now comes back once stg-hub has it. The ops manager has been woken to deliver it.",
    );
  });

  it("names afk, and what afk does after a failure, where afk prepared it", () => {
    expect(stagingStepLine({ target: "stg-hub", commit, at: "waiting", byAfk: true })).toBe(
      "Staging takes this release first: afk delivers stg-hub at d24c01f, and Install now comes back once stg-hub has it. afk delivers it once nothing else holds stg-hub.",
    );
    expect(stagingStepLine({ target: "stg-hub", commit, at: "failed", byAfk: true })).toMatch(/afk tries it again, and wakes the ops manager after the third try\.$/);
    expect(stagingStepLine({ target: "stg-hub", commit, at: "delivering", byAfk: true })).toMatch(/stg-hub is installing it now\.$/);
  });
});
