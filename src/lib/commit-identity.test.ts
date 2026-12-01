import { describe, expect, it } from "vitest";
import { agentAuthor, commitDomain, gitIdentityEnv, noreplyAt, personTrailerValue } from "./commit-identity";
import { certificationFrom, certificationQuestion, DCO_ANSWERS } from "./dco";
import { landingLine } from "./context";
import type { DeferredQuestion } from "./domain/cards";

/** Who an agent's commit names (AFK-1042): afk, never a person. */
describe("an agent's git identity", () => {
  it("is afk, named with its ref, at the AFK's no-reply address, as author and committer", () => {
    expect(agentAuthor("AFK-1042", "afk.dev-squad.com")).toEqual({ name: "afk (AFK-1042)", email: "noreply@afk.dev-squad.com" });
    expect(gitIdentityEnv("SHOP-7", "afk.example")).toEqual({
      GIT_AUTHOR_NAME: "afk (SHOP-7)",
      GIT_AUTHOR_EMAIL: "noreply@afk.example",
      GIT_COMMITTER_NAME: "afk",
      GIT_COMMITTER_EMAIL: "noreply@afk.example",
    });
    expect(noreplyAt("localhost")).toBe("noreply@localhost");
  });

  it("takes the first board origin's host for its domain, where a hub answers at a second name too (AFK-8628)", async () => {
    const g = globalThis as unknown as { __afkCommitDomain?: string };
    const saved = { origin: process.env.AFK_BOARD_ORIGIN, told: process.env.AFK_COMMIT_DOMAIN };
    delete g.__afkCommitDomain;
    delete process.env.AFK_COMMIT_DOMAIN;
    process.env.AFK_BOARD_ORIGIN = "https://afk.localhost:9443,https://mac.example.ts.net";
    try {
      expect(await commitDomain()).toBe("afk.localhost");
    } finally {
      delete g.__afkCommitDomain;
      for (const [k, v] of [["AFK_BOARD_ORIGIN", saved.origin], ["AFK_COMMIT_DOMAIN", saved.told]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("names a person in a trailer by name and email, or by name where afk holds no email", () => {
    expect(personTrailerValue("Sam Okafor", "sam@example.com")).toBe("Sam Okafor <sam@example.com>");
    expect(personTrailerValue("Sam Okafor", null)).toBe("Sam Okafor");
    // A Mac's tailnet login is held as its email, and isn't an address.
    expect(personTrailerValue("Avery Quinn", "avery@github")).toBe("Avery Quinn");
    expect(personTrailerValue("Sam Okafor", "sam@mail.example.co.uk")).toBe("Sam Okafor <sam@mail.example.co.uk>");
  });
});

const row = (over: Partial<DeferredQuestion>): DeferredQuestion =>
  ({ id: "q", answeredAt: null, withdrawnAt: null, labels: null, answeredBy: null, ...over }) as DeferredQuestion;

describe("a DCO certification", () => {
  it("is the newest one put that wasn't withdrawn", () => {
    expect(certificationFrom([])).toEqual({ state: "none" });
    expect(certificationFrom([row({ withdrawnAt: "t" })])).toEqual({ state: "none" });
    expect(certificationFrom([row({ id: "open" })])).toEqual({ state: "open", id: "open" });
    const sam = { id: "p1", name: "Sam" };
    expect(certificationFrom([row({ answeredAt: "t", labels: [DCO_ANSWERS.yes], answeredBy: sam })])).toEqual({ state: "certified", by: sam, at: "t" });
    expect(certificationFrom([row({ answeredAt: "t", labels: [DCO_ANSWERS.no], answeredBy: sam })])).toEqual({ state: "declined", by: sam, at: "t" });
    // Words typed into Other are not a yes.
    expect(certificationFrom([row({ answeredAt: "t", labels: [], answeredBy: sam })]).state).toBe("declined");
  });

  it("asks in DCO 1.1's terms, naming the todo, the repo and what it changes", () => {
    const q = certificationQuestion({ ref: "AFK-9", title: "Fix the lander", repo: "afk", diff: "+1 -0 a.ts\n+2 -1 b.ts" });
    expect(q).toContain("AFK-9's contribution to afk under the Developer Certificate of Origin 1.1");
    expect(q).toContain("- (d) and you understand that the contribution and a record of it, including your sign-off, are public");
    expect(q).toContain("AFK-9: Fix the lander");
    expect(q).toContain("- `+2 -1 b.ts`");
  });

  it("is named on a DCO repo's landing line, and only there", () => {
    expect(landingLine({ autoPush: true, lander: true, dco: true }, "own")).toMatch(/DCO: whoever owns a todo certifies each landing of it here to DCO 1.1, once/);
    expect(landingLine({ autoPush: true, lander: true }, "own")).not.toMatch(/DCO/);
  });
});
