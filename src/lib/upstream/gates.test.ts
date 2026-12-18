import { describe, expect, it } from "vitest";
import { AGREEMENT_DEFAULTS } from "../working-agreement";
import { issueFields, issueFooter, termsGate, UpstreamRefused, type TermsInput } from "./gates";
import { ConnectionRefused, OutcomeUnknown, ToolAnswered, definiteRefusal } from "../connections/types";

/** The two gates in code and the footer (AFK-2655), read with no store. */

const base: TermsInput = { productName: "Payments", terms: AGREEMENT_DEFAULTS, inForce: { inForce: true }, tracker: true, wiki: false, counts: { open: 0, lastWeek: 0 } };

describe("the footer", () => {
  it("says an agent filed it for the team, names the product and the work, says afk reads replies and how to pause it, and names no person", () => {
    const f = issueFooter({ team: "Payments platform", product: "checkout", work: { ref: "CHK-412", title: "Take a payment once" }, stopLabel: "afk-pause" });
    expect(f).toContain("**Filed by afk, an agent, not a person, for Payments platform.** afk builds checkout, and this is for its work CHK-412, *Take a payment once*.");
    expect(f).toContain("afk reads every reply here.");
    expect(f).toContain("add the label `afk-pause` to any of its issues");
    expect(issueFooter({ team: null, product: "checkout", work: null, stopLabel: "afk-pause" })).toContain("**Filed by afk, an agent, not a person.** afk builds checkout.");
  });
});

describe("the terms gate", () => {
  it("holds a weekly digest to one issue a week, naming the digest", () => {
    const terms = { ...AGREEMENT_DEFAULTS, volume: { ...AGREEMENT_DEFAULTS.volume, digest: "weekly" as const } };
    expect(termsGate("issue", { ...base, terms, counts: { open: 0, lastWeek: 1 } })?.at).toBe("volume.digest");
    expect(termsGate("issue", { ...base, terms })).toBeNull();
  });

  it("leaves comments out of the caps, and refuses a page with no wiki parent", () => {
    expect(termsGate("comment", { ...base, counts: { open: 9, lastWeek: 9 } })).toBeNull();
    expect(termsGate("page", base)?.at).toBe("wiki");
  });

  it("refuses a role the agreement doesn't name on", () => {
    expect(termsGate("issue", { ...base, role: "security_lead" })?.at).toBe("roles.security_lead");
  });
});

describe("the issue's fields", () => {
  it("come from the terms, with the confidential level only on a confidential filing", () => {
    const terms = { ...AGREEMENT_DEFAULTS, tracker: { issueType: "Task", required: { components: ["api", "web"] }, labels: ["afk"], confidential: "security-level Restricted" } };
    expect(issueFields(terms, false)).toEqual({ issue_type: "Task", components: "api, web", labels: "afk" });
    expect(issueFields(terms, true).security).toBe("security-level Restricted");
  });
});

describe("a write's outcome", () => {
  it("is a definite no only where afk refused before the call or the tool answered 4xx", () => {
    expect(definiteRefusal(new ConnectionRefused("PAY has no issue type Epic"))).toBe(true);
    expect(definiteRefusal(new ToolAnswered("Filing failed: Jira said 400", 400))).toBe(true);
    expect(definiteRefusal(new ToolAnswered("Filing failed: Jira said 502", 502))).toBe(false);
    expect(definiteRefusal(new OutcomeUnknown("Jira didn't answer within 3 s"))).toBe(false);
    expect(definiteRefusal(new TypeError("fetch failed"))).toBe(false);
  });

  it("never says nothing was written where it may have been", () => {
    expect(new UpstreamRefused("adapter", null, "Jira didn't say.", "issue", true).message).toBe("Unknown at the adapter: Jira didn't say. It may have been filed, so don't file it again.");
    expect(new UpstreamRefused("adapter", null, "Jira said 400.", "issue").message).toMatch(/Nothing was filed\.$/);
  });
});
