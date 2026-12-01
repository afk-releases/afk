/**
 * A landing as `GET /api/landings/[id]` answers it (AFK-4951), for the stills
 * that draw Activity's landing region (AFK-4953) on a board whose own
 * landings never reach the state drawn. Each step is a neutral fixture's,
 * shaped as `landing-graph.ts` makes it.
 */
import type { LandingGraphStep, LandingView } from "../src/lib/domain/chrome-status";

/** A step by its id: `rebase`, `every:<check>`, `check:<check>` (a shard's `check:<check>#<n>`), `fast-forward` or `push`. */
export function graphStep(id: string, over: Partial<LandingGraphStep> = {}): LandingGraphStep {
  const shard = /^check:(.+)#(\d+)$/.exec(id);
  const name = id.replace(/^(check|every):/, "").replace(/#\d+$/, "");
  return {
    id,
    label: id === "rebase" ? "Rebase onto main" : id === "fast-forward" ? "Fast-forward main" : id === "push" ? "Push to GitHub" : shard ? `${name} ${shard[2]}` : name,
    stage: id === "rebase" ? "rebase" : id.startsWith("every:") ? "every" : id.startsWith("check:") ? "checks" : "main",
    group: id.startsWith("every:") ? "every" : shard ? `check:${name}` : null,
    state: "passed",
    detail: null,
    startedAt: null,
    ms: null,
    waitingSince: null,
    waitedMs: null,
    usualMs: null,
    needs: [],
    ...over,
  };
}

/** The lander's own checks on every landing, passed. */
export const EVERY_PASSED = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"].map((n) => graphStep(`every:${n}`, { ms: 4_000 }));

/** A landing's read: its head and its steps, with the step `output` names showing. */
export function landingViewOf(view: Pick<LandingView, "id" | "state" | "repo" | "ref" | "branch" | "steps"> & Partial<LandingView>): LandingView {
  const done = view.steps.filter((s) => ["passed", "failed", "not_run", "reused"].includes(s.state)).length;
  return {
    productId: "e2e0prod0001",
    pull: null,
    title: null,
    doSleeps: true,
    headSha: "3f2a91c7d0e1",
    createdAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    endedAt: null,
    landedSha: null,
    verifyRound: 1,
    queue: null,
    done,
    total: view.steps.length,
    leftMs: null,
    waitingForRoom: 0,
    output: null,
    conflict: null,
    error: null,
    ...view,
  };
}
