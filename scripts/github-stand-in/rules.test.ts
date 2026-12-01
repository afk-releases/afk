import { describe, expect, it } from "vitest";
import { inForce, mergeability, mergeRefusal, methodRefusal, OPEN_RULES, withRules, WORDS, type CheckState, type PullFacts } from "./rules";

/** The branch rules of the GitHub stand-in (AFK-10410), read without git: `mergeable_state` and a merge's refusal for each combination. */

const facts = (over: Partial<PullFacts> = {}): PullFacts => ({
  open: true,
  computing: false,
  conflicts: false,
  behind: false,
  approvals: 0,
  changesRequested: false,
  checks: new Map<string, CheckState>(),
  ...over,
});
const HEAD = "a".repeat(40);
const protectedMain = withRules(OPEN_RULES, { requiredApprovals: 1, requiredChecks: ["ci"], strict: true });

describe("mergeable_state", () => {
  it("follows the rules in GitHub's order: dirty, blocked, behind, unstable, clean", () => {
    const passing = new Map<string, CheckState>([["ci", "pass"]]);
    const cases: [Partial<PullFacts>, string, boolean | null][] = [
      [{ conflicts: true, approvals: 1, checks: passing }, "dirty", false],
      [{ approvals: 0, checks: passing }, "blocked", true],
      [{ approvals: 1 }, "blocked", true],
      [{ approvals: 1, checks: new Map([["ci", "pending"]]) }, "blocked", true],
      [{ approvals: 1, checks: new Map([["ci", "fail"]]) }, "blocked", true],
      [{ approvals: 2, changesRequested: true, checks: passing }, "blocked", true],
      [{ approvals: 1, checks: passing, behind: true }, "behind", true],
      [{ approvals: 1, checks: new Map<string, CheckState>([["ci", "pass"], ["codescene", "fail"]]) }, "unstable", true],
      [{ approvals: 1, checks: new Map<string, CheckState>([["ci", "pass"], ["codescene", "pending"]]) }, "unstable", true],
      [{ approvals: 1, checks: passing }, "clean", true],
      [{ open: false }, "unknown", null],
      [{ computing: true, approvals: 1, checks: passing }, "unknown", null],
    ];
    for (const [over, state, mergeable] of cases) expect(mergeability(protectedMain, facts(over)), JSON.stringify(over, (_, v) => (v instanceof Map ? [...v] : v))).toEqual({ mergeable_state: state, mergeable });
  });

  it("reads behind as clean where nothing requires the branch up to date, and a change asked for as nothing where no approval is required", () => {
    expect(mergeability(OPEN_RULES, facts({ behind: true })).mergeable_state).toBe("clean");
    expect(mergeability(OPEN_RULES, facts({ changesRequested: true })).mergeable_state).toBe("clean");
  });
});

describe("a merge's refusal", () => {
  it("names what stops it in GitHub's words and status, in GitHub's order", () => {
    const ready = facts({ approvals: 1, checks: new Map([["ci", "pass"]]) });
    expect(mergeRefusal(protectedMain, ready, "rebase", HEAD, HEAD)).toBeNull();
    expect(mergeRefusal(protectedMain, ready, "rebase", HEAD, "b".repeat(40))).toEqual({ status: 409, message: "Head branch was modified. Review and try the merge again." });
    expect(mergeRefusal(protectedMain, facts({ open: false }), "rebase", HEAD)).toEqual({ status: 405, message: "Pull Request is not mergeable" });
    expect(mergeRefusal(withRules(protectedMain, { methods: { rebase: false } }), ready, "rebase", HEAD)).toEqual({ status: 405, message: "Rebase merges are not allowed on this repository." });
    expect(mergeRefusal(withRules(protectedMain, { methods: { squash: false } }), ready, "squash", HEAD)?.message).toBe("Squash merges are not allowed on this repository.");
    expect(mergeRefusal(withRules(protectedMain, { methods: { merge: false } }), ready, "merge", HEAD)?.message).toBe("Merge commits are not allowed on this repository.");
    expect(mergeRefusal(withRules(protectedMain, { mergeQueue: true }), ready, "rebase", HEAD)).toEqual({ status: 405, message: "Changes must be made through the merge queue" });
    expect(mergeRefusal(protectedMain, facts({ ...ready, conflicts: true }), "rebase", HEAD)?.message).toBe("Pull Request is not mergeable");
    expect(mergeRefusal(protectedMain, facts({ ...ready, approvals: 0 }), "rebase", HEAD)?.message).toBe("At least 1 approving review is required by reviewers with write access.");
    expect(mergeRefusal(withRules(protectedMain, { requiredApprovals: 2 }), ready, "rebase", HEAD)?.message).toBe("At least 2 approving reviews are required by reviewers with write access.");
    expect(mergeRefusal(protectedMain, facts({ ...ready, changesRequested: true }), "rebase", HEAD)?.message).toBe("Changes have been requested on this pull request.");
    expect(mergeRefusal(protectedMain, facts({ ...ready, checks: new Map() }), "rebase", HEAD)?.message).toBe('Required status check "ci" is expected.');
    expect(mergeRefusal(protectedMain, facts({ ...ready, checks: new Map([["ci", "fail"]]) }), "rebase", HEAD)?.message).toBe('Required status check "ci" is failing.');
    expect(mergeRefusal(protectedMain, facts({ ...ready, behind: true }), "rebase", HEAD)).toEqual({ status: 405, message: "Head branch is not up to date with the base branch." });
  });

  it("lets a failing check the rules don't require through, as GitHub merges an unstable pull request", () => {
    expect(mergeRefusal(protectedMain, facts({ approvals: 1, checks: new Map<string, CheckState>([["ci", "pass"], ["codescene", "fail"]]) }), "merge", HEAD)).toBeNull();
  });
});

describe("rulesets beside classic protection (AFK-12366)", () => {
  const ruleOnly = withRules(OPEN_RULES, {
    rulesets: [
      { id: 41, name: "main", pullRequest: { approvals: 1, dismissStale: false, methods: ["merge", "squash"] }, checks: { contexts: ["check"], strict: false } },
      { id: 42, name: "review", pullRequest: { approvals: 2, dismissStale: true, methods: ["merge", "squash", "rebase"] }, checks: null },
    ],
  });

  it("holds a merge to every ruleset and the protection together: the most approvals, every check, and only the methods all allow", () => {
    expect(inForce(withRules(ruleOnly, { requiredApprovals: 1, requiredChecks: ["ci"] }))).toMatchObject({ requiredApprovals: 2, requiredChecks: ["ci", "check"], dismissStaleApprovals: true, methods: { merge: true, squash: true, rebase: false } });
    expect(mergeability(ruleOnly, facts({ approvals: 1, checks: new Map([["check", "pass"]]) })).mergeable_state).toBe("blocked");
    expect(mergeability(ruleOnly, facts({ approvals: 2, checks: new Map([["check", "fail"]]) })).mergeable_state).toBe("blocked");
    expect(mergeability(ruleOnly, facts({ approvals: 2, checks: new Map([["check", "pass"]]) })).mergeable_state).toBe("clean");
  });

  it("refuses a method a ruleset leaves out in words of its own, after the repo's own refusal", () => {
    const ready = facts({ approvals: 2, checks: new Map([["check", "pass"]]) });
    expect(methodRefusal(ruleOnly, "rebase")).toBe(WORDS.rulesetMethod("rebase"));
    expect(mergeRefusal(ruleOnly, ready, "rebase", HEAD)).toEqual({ status: 405, message: WORDS.rulesetMethod("rebase") });
    expect(mergeRefusal(withRules(ruleOnly, { methods: { rebase: false } }), ready, "rebase", HEAD)).toEqual({ status: 405, message: WORDS.method("rebase") });
    expect(mergeRefusal(ruleOnly, ready, "squash", HEAD)).toBeNull();
  });
});
