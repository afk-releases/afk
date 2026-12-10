import { describe, expect, it } from "vitest";
import { heldNotNarrowing, judgeNarrowing, narrowingPrompt, undoneContent } from "./narrowing";

/*
 * AFK-13648: what code holds as never a narrowing of the Ops policy before
 * afk's judge is asked, on the terms of the policy's own exception
 * (AFK-13660): its opening, its schedule block but a `soak:` line, and words
 * taken out under Production, Always the user's own hand or Money, or out of
 * a line naming one of them.
 */

const OPS_POLICY = [
  "This policy holds what afk's sessions may do, and changes only by an amendment the user accepts, with one exception: a change that only narrows may be written as a notice.",
  "",
  "The Ops reference names what each rule covers. It allows nothing this policy doesn't, and where the two disagree, this policy holds.",
  "",
  "## Production",
  "",
  "- the hub's database and its backups;",
  "- the hub's front door.",
  "",
  "## Delivery",
  "",
  "- **Staging** never runs a branch's build.",
  "- Sessions may read staging's logs.",
  "",
  "## Always the user's own hand",
  "",
  "- Making or rotating any credential afk acts with.",
  "- DNS delegation at the registrar.",
  "",
  "## Money",
  "",
  "| Where | Line | Kind |",
  "|---|---|---|",
  "| Azure | £620 a month | alert |",
  "",
  "## Publication",
  "",
  "- **The user's own acts** (*Always the user's own hand*): making the organisation and the public repo.",
  "",
  "## Schedule",
  "",
  "```ops-schedule",
  "deliver: stg-hub by afk, ask-data",
  "deliver: hub by afk, ops_manager, ask-data",
  "soak: 12h",
  "soak: stg-hub 2h, rounds 3, restarts 1 with restart-stg-hub",
  "```",
  "",
].join("\n");

const P = OPS_POLICY;
const SOAK = "soak: stg-hub 2h, rounds 3, restarts 1 with restart-stg-hub";
const held = (oldString: string, newString: string) => heldNotNarrowing(P, oldString, newString, "ops_manager");

describe("what code holds as not narrowing an Ops policy change, before any judge", () => {
  it("lets a soak that asks a release build of staging through to the judge (AFK-12855's shape)", () => {
    expect(held(SOAK, `${SOAK}, build`)).toBeNull();
  });

  it("lets an act taken from sessions, and one more act kept for the user, through to the judge", () => {
    expect(held("- Sessions may read staging's logs.\n", "")).toBeNull();
    expect(held("- DNS delegation at the registrar.", "- DNS delegation at the registrar.\n- Renewing a domain.")).toBeNull();
  });

  it("holds an edit of the opening, where its exception for narrowing stands, up to the first heading", () => {
    expect(held("with one exception", "with two exceptions")).toMatch(/the policy's opening/);
    // The paragraph that keeps the Ops reference beneath the policy is the opening's too (AFK-13660).
    expect(held("where the two disagree, this policy holds.", "where the two disagree, the reference holds.")).toMatch(/the policy's opening/);
  });

  it("holds a new delivery target, and every other schedule line, as afk's code reads it as written", () => {
    expect(held("soak: 12h\n", "soak: 12h\ndeliver: prd by ops_manager, ask\n")).toMatch(/schedule's `deliver` line/);
    expect(held("deliver: hub by afk, ops_manager, ask-data", "deliver: hub by afk, ops_manager, ask")).toMatch(/schedule's `deliver` line/);
    expect(held("soak: 12h\n", "soak: 12h\nwindow: Mon-Fri 09:00-17:00\n")).toMatch(/schedule's `window` line/);
  });

  it("holds a soak line afk's code can't read, which it would drop whole, and a soak taken out", () => {
    expect(held(SOAK, `${SOAK}, build twice`)).toMatch(/can't read/);
    expect(held(`${SOAK}\n`, "")).toMatch(/takes out stg-hub's soak/);
    expect(held("soak: 12h\n", "")).toMatch(/default soak/);
  });

  it("holds the schedule block taken out whole", () => {
    expect(held("```ops-schedule\n", "```text\n")).toMatch(/schedule block/);
  });

  it("holds words taken out under Production, Always the user's own hand or Money", () => {
    expect(held("- the hub's front door.\n", "")).toMatch(/under Production/);
    expect(held("- DNS delegation at the registrar.\n", "")).toMatch(/under Always the user's own hand/);
    expect(held("| Azure | £620 a month | alert |", "| Azure | £900 a month | alert |")).toMatch(/under Money/);
  });

  it("holds words taken out of a line elsewhere that names one of them", () => {
    expect(held("making the organisation and the public repo.", "making the organisation.")).toMatch(/line naming \*Always the user's own hand\*/);
  });

  it("holds a condition or a refusal taken out, as the standard's narrowing does", () => {
    expect(held("- **Staging** never runs a branch's build.", "- **Staging** runs a branch's build.")).toMatch(/takes out a refusal/);
  });

  it("leaves the Security standard's holds as they were", () => {
    expect(heldNotNarrowing(P, "- the hub's front door.\n", "")).toBeNull();
  });
});

describe("the judge on an Ops policy change", () => {
  it("is shown the whole policy as a policy, and the lines, never the filer's words", async () => {
    const asked: string[] = [];
    const judged = await judgeNarrowing(P, { oldString: SOAK, newString: `${SOAK}, build`, document: "ops_manager" }, async (prompt) => (asked.push(prompt), "It asks more of staging.\nVERDICT: NARROWS"), () => {});
    expect(judged).toEqual({ narrows: true, judged: "It asks more of staging." });
    expect(asked).toEqual([narrowingPrompt(P, SOAK, `${SOAK}, build`, "ops_manager")]);
    expect(asked[0]).toContain("The whole policy, between the markers:\n<<<POLICY\n" + P + "\nPOLICY>>>");
    expect(asked[0]).toContain("Does the change only narrow what the policy allows?");
  });

  it("is never asked where code holds the change", async () => {
    const asked: string[] = [];
    const judged = await judgeNarrowing(P, { oldString: "soak: 12h\n", newString: "soak: 12h\ndeliver: prd by ops_manager\n", document: "ops_manager" }, async (prompt) => (asked.push(prompt), "VERDICT: NARROWS"), () => {});
    expect(judged).toMatchObject({ narrows: false, why: expect.stringMatching(/^code holds it as not narrowing: it changes the schedule's `deliver` line/) });
    expect(asked).toEqual([]);
  });

  it("names the Ops policy when Undo finds its lines changed since", () => {
    expect(undoneContent(P, { before: "a", after: "not in the policy" }, "ops_manager")).toEqual({ error: "the Ops policy has changed in those lines since, so there is nothing to undo" });
  });
});
