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

  it("says making a fixture repository stays a person's act while the steps bind a fixture product to its client's connection, and that Reading CI lapses during the lease", () => {
    expect(steps).toContain("Making a fixture repository and changing its visibility stay a person's own act");
    // A binding to a connection the fixture client already holds is the steps' own (AFK-13709).
    expect(steps).toContain("Your steps also bind an unmanaged fixture product to a connection its fixture client already holds (AFK-13709), yourself and never as an ask");
    expect(steps).toContain("while the lease stands this session's Reading CI token is not put in");
  });
});

/** AFK-13932: `staging_steps` tells a proof Do where its steps read back what they pressed, so a live check reads the rows, not the hub log. */
describe("staging_steps' words about reading back a proof's presses", () => {
  const steps = stagingReadsTools({ productId: "p", sessionId: "s" }).find((t) => t.name === "staging_steps")!.description;

  it("names the records route and what it answers, and the addedBy the connections read sends", () => {
    expect(steps).toContain("`GET /api/proof-session/records` answers `presses`, your ref's proof_session_presses rows, and `settingWrites`");
    expect(steps).toContain("the connections `GET` sends `addedBy`, `a proof's steps · <your ref>`, on each use your steps added");
    expect(steps).toContain("rather than the staging hub log's `proof-session` line");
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

/** AFK-11149: `staging_steps` tells a Do that a run on staging's Kiro seat on the Ops policy's terms needs no question, and what it reads before each Start. */
describe("staging_steps' words about a run on staging's Kiro seat", () => {
  const steps = stagingReadsTools({ productId: "p", sessionId: "s" }).find((t) => t.name === "staging_steps")!.description;

  it("says such a run needs no question, and where its terms are", () => {
    expect(steps).toContain("A run on staging's Kiro seat, taken as steps of the proof on your own todo, needs no question to the ops manager where it keeps the terms the Ops policy sets under *Delivery* › *Staging* › *Its Kiro account*");
  });

  it("names what the Do reads before each Start, how the run counts and what stays a question", () => {
    expect(steps).toContain("`GET /api/pools?scope=<a fixture product whose pool holds it>`");
    expect(steps).toContain("`GET /api/accounts` (`uses.sessions`, its sessions not yet ended, whatever product they run on): none but your run's own may be live");
    expect(steps).toContain("to the first reading 15 minutes after your last session ends");
    expect(steps).toContain("You end your run's fixture Dos and their Verifies there yourself (`POST /api/sessions/<id>/end`), and no other session");
    expect(steps).toContain("A held or signed-out seat, a run past the policy's cap, a run that needs staging's hub held and a run cut a second time are still questions to the ops manager first");
  });
});
