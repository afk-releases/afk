/**
 * What the tests of landing through pull requests share (AFK-10411,
 * AFK-10615): a world of the lander's moved onto a repo on the GitHub
 * stand-in, a merge followed to its end, and a landing asked for and
 * watched while the lander runs it again. The stand-in itself ships in no
 * image and is named only by the tests (`no-image.test.ts`), so each test
 * file opens it and hands it in, by the shape this reads of it.
 */
import type { HostRoute } from "./git-hosts";
import { execFileSync } from "node:child_process";
import { expect, onTestFinished, vi } from "vitest";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import type { Landing } from "./domain/chrome-status";
import { gitHosts } from "./lander-stand-ins";
import { requestLanding, settlingOf } from "./lander";
import { forgetConditionalReads } from "./pull-requests/github";
import { CHECKS_BY_REBASE } from "./pull-requests/setting";
import { watchLanding, type WatchReads } from "./pull-requests/watch";
import { git } from "./lander-testing";

/** The stand-in, as these helpers read it: `R` its repo. */
export interface StandInReach<R extends { dir: string }> {
  gitUrl(repo: string): string;
  state: { addRepo(a: { repo: string; rules?: Record<string, unknown> }): Promise<R> };
}

/** Six minutes after now: past the wait for checks to appear. */
export const later: WatchReads = { now: () => Date.now() + 6 * 60_000 };

/**
 * Move a world's repo onto a stand-in repo holding afk's main, where main
 * needs one approval, landing through pull requests by rebase, reached by a
 * fixture token connection.
 */
export async function toGitHub<W extends { product: { id: string }; repo: { localPath: string } }, R extends { dir: string }>(gh: StandInReach<R>, token: string, w: W, rules: Record<string, unknown> = {}) {
  const name = `app-${Math.random().toString(36).slice(2, 8)}`;
  const full = `acme/${name}`;
  const ghRepo = await gh.state.addRepo({ repo: full, rules: { requiredApprovals: 1, ...rules } });
  execFileSync("git", ["push", "-q", "-f", ghRepo.dir, "HEAD:refs/heads/main"], { cwd: w.repo.localPath });
  await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: gh.gitUrl(full), pullRequests: CHECKS_BY_REBASE });
  const route: HostRoute = {
    id: "h",
    connectionId: "k",
    clientId: "c",
    clientName: "Acme",
    name: "stand-in",
    purpose: "land",
    productId: null,
    host: "127.0.0.1",
    repos: [full],
    kind: "token",
    credentialRef: "unused",
    credential: { kind: "token", user: null, token },
    pin: null,
    fixture: true,
  };
  gitHosts.list = [route];
  onTestFinished(() => void (gitHosts.list = []));
  forgetConditionalReads();
  const ghMain = () => git(ghRepo.dir, "rev-parse", "main");
  return { ...w, full, ghRepo, ghMain };
}

/**
 * One look of the watch at a landing whose pull request is merged, or
 * merges now: it puts the merge's settling on the repo's queue and returns
 * (AFK-10615); this waits for that settling, and says how it ended.
 */
export async function merges(landing: Landing, reads?: WatchReads): Promise<"landed" | "merged" | null> {
  expect(await watchLanding(landing, reads)).toEqual({ kind: "settling", queued: true });
  return await settlingOf(landing.id)!;
}

const row = async (id: string) => (await storeLandings.getLanding(id))!;

/** Each try a landing gave up to the lander's side, as its row records them. */
export const triesOf = (l: { result?: Record<string, unknown> | null }) => (l.result?.tries ?? []) as { at: string; kind: string; error: string }[];

/** Leave a landing that fails on the lander's side waiting up to `forMs`, the first gap `ms`, until the case is over (AFK-4822). */
export function requeueing(forMs: number, ms: number) {
  const was = { forMs: process.env.AFK_LANDER_REQUEUE_FOR_MS, ms: process.env.AFK_LANDER_REQUEUE_MS };
  process.env.AFK_LANDER_REQUEUE_FOR_MS = String(forMs);
  process.env.AFK_LANDER_REQUEUE_MS = String(ms);
  onTestFinished(() => {
    if (was.forMs === undefined) delete process.env.AFK_LANDER_REQUEUE_FOR_MS;
    else process.env.AFK_LANDER_REQUEUE_FOR_MS = was.forMs;
    if (was.ms === undefined) delete process.env.AFK_LANDER_REQUEUE_MS;
    else process.env.AFK_LANDER_REQUEUE_MS = was.ms;
  });
}

/** Ask for a landing of a pushed branch, as `land`'s two calls do, without waiting for its end: its id. */
export async function ask(productId: string, ref: string, branch: string): Promise<string> {
  const role = await storeSessions.createSession("product", productId, "Role");
  const req = { productId, repoName: "app", sessionId: role.id, ref, todoRef: ref, branch };
  const first = await requestLanding(req);
  if (!("preview" in first)) throw new Error("the first call should only preview");
  const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
  if (!("landing" in second)) throw new Error("the confirming call should land");
  return second.landing.id;
}

/** Until the landing's row satisfies `test`. */
export const until = (id: string, test: (l: Awaited<ReturnType<typeof row>>) => void, timeout = 30_000) =>
  vi.waitFor(async () => {
    const l = await row(id);
    test(l);
    return l;
  }, { timeout, interval: 50 });
