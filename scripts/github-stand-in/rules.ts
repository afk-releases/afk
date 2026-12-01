/**
 * A repo's branch rules on the GitHub stand-in (AFK-10410), and what GitHub
 * makes of a pull request under them: its `mergeable_state`, and the refusal
 * a merge meets. Pure, so each combination is read without git.
 *
 * `mergeable_state` follows GitHub's own order: `dirty` where the head
 * conflicts with the base, `blocked` where a required approval or check is
 * short, `behind` where the rule requires the branch up to date and it isn't,
 * `unstable` where a check the rules don't require failed or hasn't reported,
 * else `clean`. A closed pull request, or one GitHub is still working out,
 * reads `unknown` with `mergeable` null.
 */

/**
 * The rules on a repo's main, as GitHub keeps them (AFK-12366): classic
 * branch protection (the fields from `requiredApprovals` to `strict`), the
 * repo's settings, and its rulesets, kept apart from the protection as
 * GitHub keeps them. GraphQL's `refUpdateRule` shows the protection alone,
 * REST's `rules/branches` the rulesets alone; a merge meets them all, as
 * {@link inForce} combines them.
 */
export type Rules = {
  /** Approving reviews classic protection requires, 0 for none. */
  requiredApprovals: number;
  /** A push to the pull request's branch dismisses the approvals given before it. */
  dismissStaleApprovals: boolean;
  /** The check runs or commit statuses, by name or context, that must pass at the head. */
  requiredChecks: string[];
  /** The branch must hold the base's tip before it merges ("Require branches to be up to date"). */
  strict: boolean;
  /** Main takes changes only through a merge queue, so a merge through the API is refused. */
  mergeQueue: boolean;
  /** How the merge queue merges each entry, its own setting apart from the methods a pull request may merge by (AFK-10417). */
  queueMethod: MergeMethod;
  /** The merge methods the repo allows. */
  methods: Record<MergeMethod, boolean>;
  /** The repo allows auto-merge. */
  autoMerge: boolean;
  /** The rulesets that apply to main, each beside the protection. */
  rulesets: Ruleset[];
  /** What GitHub answers the rulesets read with in their place: 403 as for a private repo on GitHub Free, 404 as on an Enterprise Server too old for them, or null where it serves them. */
  rulesetsRefused: 403 | 404 | null;
};

export type MergeMethod = "merge" | "squash" | "rebase";

/** One of a repo's rulesets on main: its `pull_request` and `required_status_checks` rules, where it has them. */
export type Ruleset = {
  id: number;
  name: string;
  pullRequest: { approvals: number; dismissStale: boolean; methods: MergeMethod[] } | null;
  checks: { contexts: string[]; strict: boolean } | null;
};

/** No protection, every method allowed, auto-merge off: a new repo's settings. */
export const OPEN_RULES: Rules = {
  requiredApprovals: 0,
  dismissStaleApprovals: false,
  requiredChecks: [],
  strict: false,
  mergeQueue: false,
  queueMethod: "merge",
  methods: { merge: true, squash: true, rebase: true },
  autoMerge: false,
  rulesets: [],
  rulesetsRefused: null,
};

/** A rules patch, as an act changes them: anything left out stays. */
export type RulesPatch = Partial<Omit<Rules, "methods">> & { methods?: Partial<Record<MergeMethod, boolean>> };

export function withRules(rules: Rules, patch: RulesPatch): Rules {
  return {
    ...rules,
    ...patch,
    methods: { ...rules.methods, ...patch.methods },
    requiredChecks: [...(patch.requiredChecks ?? rules.requiredChecks)],
    rulesets: (patch.rulesets ?? rules.rulesets).map((r) => ({ ...r, pullRequest: r.pullRequest && { ...r.pullRequest, methods: [...r.pullRequest.methods] }, checks: r.checks && { ...r.checks, contexts: [...r.checks.contexts] } })),
  };
}

/**
 * The rules a merge meets, protection and rulesets together (AFK-12366):
 * the most approvals any asks, every check any requires, either's
 * up-to-date and stale-approval rules, and only the methods both the repo
 * and every ruleset's `pull_request` rule allow.
 */
export function inForce(rules: Rules): Rules {
  const prs = rules.rulesets.flatMap((r) => (r.pullRequest ? [r.pullRequest] : []));
  const checks = rules.rulesets.flatMap((r) => (r.checks ? [r.checks] : []));
  const allowed = (m: MergeMethod) => rules.methods[m] && prs.every((p) => p.methods.includes(m));
  return {
    ...rules,
    requiredApprovals: Math.max(rules.requiredApprovals, ...prs.map((p) => p.approvals)),
    dismissStaleApprovals: rules.dismissStaleApprovals || prs.some((p) => p.dismissStale),
    requiredChecks: [...new Set([...rules.requiredChecks, ...checks.flatMap((c) => c.contexts)])],
    strict: rules.strict || checks.some((c) => c.strict),
    methods: { merge: allowed("merge"), squash: allowed("squash"), rebase: allowed("rebase") },
  };
}

/** GitHub's words refusing a merge by `method`, the repo's setting's or a ruleset's, or null where both allow it. */
export function methodRefusal(rules: Rules, method: MergeMethod): string | null {
  if (!rules.methods[method]) return WORDS.method(method);
  return inForce(rules).methods[method] ? null : WORDS.rulesetMethod(method);
}

/** How one check reads at the head: passed, failed, or not finished (or not reported). */
export type CheckState = "pass" | "fail" | "pending";

/** A check run's conclusion GitHub counts as passing a required check. */
export const PASSING = new Set(["success", "neutral", "skipped"]);

/** What the rules are read against: the pull request as it stands now. */
export type PullFacts = {
  open: boolean;
  /** GitHub hasn't worked out mergeability yet (an act makes the next reads say so). */
  computing: boolean;
  /** The head conflicts with the base. */
  conflicts: boolean;
  /** The head doesn't hold the base's tip. */
  behind: boolean;
  /** Approvals that count: the latest review of each person other than the author, not dismissed. */
  approvals: number;
  /** Someone's latest review asks for changes. */
  changesRequested: boolean;
  /** Each check at the head by name, the latest run or status of each. */
  checks: Map<string, CheckState>;
};

export type MergeableState = "clean" | "blocked" | "behind" | "dirty" | "unstable" | "unknown";

/** The `mergeable` and `mergeable_state` GitHub answers a read of the pull request with. */
export function mergeability(kept: Rules, facts: PullFacts): { mergeable: boolean | null; mergeable_state: MergeableState } {
  const rules = inForce(kept);
  if (!facts.open || facts.computing) return { mergeable: null, mergeable_state: "unknown" };
  if (facts.conflicts) return { mergeable: false, mergeable_state: "dirty" };
  if (blockedBy(rules, facts)) return { mergeable: true, mergeable_state: "blocked" };
  if (rules.strict && facts.behind) return { mergeable: true, mergeable_state: "behind" };
  const others = [...facts.checks].filter(([name]) => !rules.requiredChecks.includes(name));
  if (others.some(([, s]) => s !== "pass")) return { mergeable: true, mergeable_state: "unstable" };
  return { mergeable: true, mergeable_state: "clean" };
}

/** The first rule a required review or check breaks, in GitHub's words, or null. */
function blockedBy(rules: Rules, facts: PullFacts): string | null {
  if (rules.requiredApprovals > 0 && facts.changesRequested) return WORDS.changesRequested;
  if (facts.approvals < rules.requiredApprovals) return WORDS.approvals(rules.requiredApprovals);
  for (const name of rules.requiredChecks) {
    const state = facts.checks.get(name);
    if (state === "fail") return WORDS.checkFailing(name);
    if (state !== "pass") return WORDS.checkExpected(name);
  }
  return null;
}

/** GitHub's words for each refusal, as its REST API answers a merge. */
export const WORDS = {
  notMergeable: "Pull Request is not mergeable",
  headModified: "Head branch was modified. Review and try the merge again.",
  method: (m: MergeMethod) => ({ merge: "Merge commits are not allowed on this repository.", squash: "Squash merges are not allowed on this repository.", rebase: "Rebase merges are not allowed on this repository." })[m],
  /** The stand-in's own words for a method a ruleset forbids: GitHub's are unconfirmed. */
  rulesetMethod: (m: MergeMethod) => `Repository rule violations found: merging by ${m} is not allowed by a ruleset on this branch.`,
  mergeQueue: "Changes must be made through the merge queue",
  approvals: (n: number) => `At least ${n} approving review${n === 1 ? " is" : "s are"} required by reviewers with write access.`,
  changesRequested: "Changes have been requested on this pull request.",
  checkExpected: (name: string) => `Required status check "${name}" is expected.`,
  checkFailing: (name: string) => `Required status check "${name}" is failing.`,
  behind: "Head branch is not up to date with the base branch.",
  cantRebase: "This branch can't be rebased",
  merged: "Pull Request successfully merged",
  autoMergeOff: "Auto merge is not allowed for this repository",
  cleanStatus: "Pull request is in clean status",
  noQueue: "Pull request's base branch is not configured to use a merge queue",
  headExpected: "Head sha didn't match expected head sha",
  closed: "Pull request is closed",
};

/**
 * Why a pull request can't join main's merge queue (AFK-10417), in GitHub's
 * words, or null where it can: the queue checks the head as it will merge,
 * so neither the up-to-date rule nor the queue itself stands in the way.
 */
export function enqueueRefusal(kept: Rules, facts: PullFacts): string | null {
  const rules = inForce(kept);
  if (!rules.mergeQueue) return WORDS.noQueue;
  if (!facts.open) return WORDS.closed;
  if (facts.conflicts) return WORDS.notMergeable;
  return blockedBy(rules, facts);
}

/**
 * Whether a merge with `method` at `sha` may go ahead, or GitHub's status and
 * words for the refusal, in the order GitHub tries them. `headSha` is the
 * head as it stands; `sha`, where the caller pinned one, must equal it.
 */
export function mergeRefusal(kept: Rules, facts: PullFacts, method: MergeMethod, headSha: string, sha?: string): { status: 405 | 409; message: string } | null {
  const rules = inForce(kept);
  if (!facts.open) return { status: 405, message: WORDS.notMergeable };
  if (sha && sha !== headSha) return { status: 409, message: WORDS.headModified };
  const off = methodRefusal(kept, method);
  if (off) return { status: 405, message: off };
  if (rules.mergeQueue) return { status: 405, message: WORDS.mergeQueue };
  if (facts.conflicts) return { status: 405, message: WORDS.notMergeable };
  const blocked = blockedBy(rules, facts);
  if (blocked) return { status: 405, message: blocked };
  if (rules.strict && facts.behind) return { status: 405, message: WORDS.behind };
  return null;
}
