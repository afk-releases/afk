import { describe, expect, it } from "vitest";
import { stagingReadsTools } from "./staging-reads";

/**
 * AFK-9602: `staging_steps` tells a proof Do what its lease reaches on the
 * GitHub fixture organization, and what stays a person's, pinned here so a
 * rewording keeps each of them.
 */
describe("staging_steps' words about GitHub", () => {
  const steps = stagingReadsTools({ productId: "p", sessionId: "s" }).find((t) => t.name === "staging_steps")!.description;

  it("says what the lease reaches there, and that commits go through the API, never git push", () => {
    expect(steps).toContain("for any method on `/repos/<organization>/<repo>` and everything under it");
    expect(steps).toContain("through the API's contents, git data, releases, issues and pulls endpoints, never `git push`");
    expect(steps).toContain("Every other api.github.com path stays read-only with nothing put in");
  });

  it("says making and binding a fixture repository stay a person's act, and that Reading CI lapses during the lease", () => {
    expect(steps).toContain("Making a fixture repository, changing its visibility, and binding one to a staging product stay a person's own act");
    expect(steps).toContain("while the lease stands this session's Reading CI token is not put in");
  });
});

/** AFK-10400: both leases say their end waits for the gateway to stop putting their tokens in, as their start waits for it, and that they lapse short of two hours, so the gateway has stopped by then. */
describe("staging_reads' and staging_steps' words about an end", () => {
  for (const name of ["staging_reads", "staging_steps"]) {
    it(`${name} says its end is answered once every replica has stopped, and when it lapses`, () => {
      const words = stagingReadsTools({ productId: "p", sessionId: "s" }).find((t) => t.name === name)!.description;
      expect(words).toContain("`end: true` ends your lease, answered once every replica of your cell's gateway has stopped putting its tokens in");
      expect(words).not.toContain("ends your lease now");
      expect(words).toContain("lapses at `expiresAt`, five minutes short of two hours after you lease it, so your cell's gateway has stopped putting it in by then");
    });
  }
});
