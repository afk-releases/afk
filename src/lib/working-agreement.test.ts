import { describe, expect, it } from "vitest";
import { applyEdit } from "./apply-edit";
import {
  AGREEMENT_DEFAULTS,
  agreementInForce,
  agreementRefusal,
  agreementSections,
  NO_PLACES,
  parseAgreement,
  roleEdit,
  termsInWords,
  type AgreementPlaces,
} from "./working-agreement";

const TERMS = `tracker:
  issue_type: Task
  required:
    components: [api]
  labels: [afk]
  confidential: restricted   # or: none
wiki:
  parent: Notes from afk
roles:
  architect: on
  security_lead: on
  tech_lead: off
pull_requests: off
volume:
  open_at_once: 5
  new_per_week: 3
  digest: off
follow_up:
  nudge_after_days: 14
  then: owner
stop:
  label: afk-pause
`;

const body = (terms: string, extra = "") => `# Working agreement: Payments API

## Terms

\`\`\`working-agreement
${terms}\`\`\`

## Who they are and how they work

The Payments team triages on Tuesdays.

## What is worth filing

- A change the checkout needs in the spec.

## What not to file

- Refactoring suggestions.

## How they like issues written

- Their *API change* template.

## What they have asked of afk

- No @-mentions.
${extra}`;

const PLACES: AgreementPlaces = {
  code: { tool: "github", place: "example-org/payments-api" },
  tracker: { tool: "jira", place: "example.atlassian.net/PAY", confidential: "a restricted security level" },
  wiki: { tool: "confluence", place: "example.atlassian.net/PAY" },
};

describe("the Working agreement's block", () => {
  it("reads the template's terms", () => {
    const parsed = parseAgreement(body(TERMS))!;
    expect(parsed.errors).toEqual([]);
    expect(parsed.terms.tracker).toEqual({ issueType: "Task", required: { components: ["api"] }, labels: ["afk"], confidential: "restricted" });
    expect(parsed.terms.roles).toEqual({ architect: true, security_lead: true, tech_lead: false });
    expect(parsed.terms.wiki).toEqual({ parent: "Notes from afk" });
  });

  it("gives a missing field its default", () => {
    const parsed = parseAgreement(body("tracker:\n  labels: [afk]\n"))!;
    expect(parsed.errors).toEqual([]);
    expect(parsed.terms).toEqual({ ...AGREEMENT_DEFAULTS, tracker: { ...AGREEMENT_DEFAULTS.tracker, labels: ["afk"] } });
    expect(parsed.terms.followUp.nudgeAfterDays).toBe(14);
    expect(parsed.terms.stop.label).toBe("afk-pause");
    expect(parsed.terms.volume.digest).toBe("off");
  });

  it("refuses a field it doesn't know, at any depth", () => {
    const refusal = agreementRefusal(body(`${TERMS}reviewers: [sam]\n`), PLACES);
    expect(refusal).toMatch(/reviewers is not a field the agreement knows/);
    expect(agreementRefusal(body(TERMS.replace("labels: [afk]", "labels: [afk]\n  priority: High")), PLACES)).toMatch(/tracker\.priority is not a field/);
  });

  it("takes only off for pull requests", () => {
    expect(agreementRefusal(body(TERMS.replace("pull_requests: off", "pull_requests: on")), PLACES)).toMatch(/pull_requests takes only off/);
    expect(agreementRefusal(body(TERMS), PLACES)).toBeNull();
  });

  it("refuses a wiki entry with no wiki connection", () => {
    expect(agreementRefusal(body(TERMS), { ...PLACES, wiki: null })).toMatch(/no wiki connection/);
    expect(agreementRefusal(body(TERMS.replace("wiki:\n  parent: Notes from afk\n", "")), { ...PLACES, wiki: null })).toBeNull();
  });

  it("refuses a confidential route the tracker doesn't offer, and takes none", () => {
    const github = { ...PLACES, tracker: { tool: "github-issues", place: "example-org/payments-api", confidential: null } };
    expect(agreementRefusal(body(TERMS), github)).toMatch(/github-issues offers none/);
    expect(agreementRefusal(body(TERMS.replace("confidential: restricted", "confidential: none")), github)).toBeNull();
    expect(agreementRefusal(body(TERMS), { ...PLACES, tracker: null })).toMatch(/no tracker connection/);
  });

  it("holds the body to the terms and the sections", () => {
    expect(agreementRefusal(body(TERMS, "\n## Accepted\n\nBy Laurence, 3 Nov.\n"), PLACES)).toMatch(/"## Accepted" is not one of its sections/);
    expect(agreementRefusal(body(TERMS).replace("## What not to file", "## Avoid"), PLACES)).toMatch(/no ## What not to file section/);
    expect(agreementRefusal("# Working agreement\n\nNo terms.", NO_PLACES)).toMatch(/no ```working-agreement block/);
    expect(agreementRefusal(body("roles: [architect\n"), PLACES)).toMatch(/don't read as YAML/);
  });

  it("reads its sections past a fenced block", () => {
    expect(agreementSections(body(TERMS)).map((s) => s.heading)).toEqual([
      "Terms",
      "Who they are and how they work",
      "What is worth filing",
      "What not to file",
      "How they like issues written",
      "What they have asked of afk",
    ]);
  });
});

describe("in force", () => {
  it("is in force once accepted and while not paused", () => {
    expect(agreementInForce({ acceptedAt: "2026-11-09T10:00:00.000Z" }, false)).toEqual({ inForce: true });
  });

  it("is not in force with no agreement, unaccepted, or paused", () => {
    expect(agreementInForce(null, false)).toEqual({ inForce: false, why: "none" });
    expect(agreementInForce({ acceptedAt: null }, false)).toEqual({ inForce: false, why: "not_accepted" });
    expect(agreementInForce({ acceptedAt: "2026-11-09T10:00:00.000Z" }, true)).toEqual({ inForce: false, why: "paused" });
  });
});

describe("the terms in words", () => {
  it("draws one row per field, as board 2 does", () => {
    const rows = termsInWords(parseAgreement(body(TERMS))!.terms, PLACES, "Payments API");
    expect(rows.map((r) => r.label)).toEqual(["Reads", "Files in", "Security findings", "Writes pages in", "Roles", "Pull requests", "How much", "Each issue says", "Following up", "To pause afk"]);
    const words = Object.fromEntries(rows.map((r) => [r.label, r.words]));
    expect(words["Files in"]).toBe("Jira PAY, as a Task, with components api, labelled afk");
    expect(words["Writes pages in"]).toBe("Confluence PAY, under Notes from afk, and only pages afk made");
    expect(words.Roles).toBe("Architect and Security lead on. Tech lead off.");
    expect(words["How much"]).toBe("At most 5 open at once, and 3 new a week");
    expect(words["To pause afk"]).toBe("The team adds the label afk-pause to any afk issue");
  });
});

describe("a role's edit", () => {
  it("turns a role's line on", () => {
    const content = body(TERMS);
    const edit = roleEdit(content, "tech_lead", true)!;
    const after = applyEdit(content, edit.oldString, edit.newString, false);
    expect(parseAgreement(after)!.terms.roles).toEqual({ architect: true, security_lead: true, tech_lead: true });
  });

  it("adds a line under roles where the role has none, and a roles map where there is none", () => {
    const missing = body(TERMS.replace("  tech_lead: off\n", ""));
    const added = applyEdit(missing, roleEdit(missing, "tech_lead", true)!.oldString, roleEdit(missing, "tech_lead", true)!.newString, false);
    expect(parseAgreement(added)!.terms.roles.tech_lead).toBe(true);
    const none = body("tracker:\n  labels: [afk]\n");
    const edit = roleEdit(none, "architect", true)!;
    const made = applyEdit(none, edit.oldString, edit.newString, false);
    expect(parseAgreement(made)!.errors).toEqual([]);
    expect(parseAgreement(made)!.terms.roles.architect).toBe(true);
  });

  it("is null where the role already reads so", () => {
    expect(roleEdit(body(TERMS), "architect", true)).toBeNull();
  });
});
