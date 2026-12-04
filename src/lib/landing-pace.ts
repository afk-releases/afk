import type { RestTodo } from "./rest-compaction";
import { getLanding, landingPaceMs, landingsAhead } from "./store/bound/landings";
import { landingRepoWindows } from "./store/bound/line-speed";
import { landingsByRepoIn } from "./line-speed";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The repo's median run over the trailing week, as its cards' starts are estimated from, or null where none landed. */
export async function medianRunOf(productId: string, repoName: string, now = Date.now()): Promise<number | null> {
  const [week] = await landingsByRepoIn({ landingRepoWindows }, [{ from: new Date(now - WEEK_MS), to: new Date(now) }], { productIds: [productId], repo: repoName });
  return week?.find((f) => f.productId === productId && f.repo === repoName)?.runMs ?? null;
}

/**
 * How long a repo's landings take, over the trailing week, as the gate on
 * compacting before a wait on one reads them (AFK-13097): `paceMs`, the
 * time its queue takes to move one landing on (`landingPaceMs`), and
 * `runMs`, its median run. Either is null where the week has none.
 */
export async function landingPaceOf(productId: string, repoName: string, now = Date.now()): Promise<{ paceMs: number | null; runMs: number | null }> {
  const [paceMs, runMs] = await Promise.all([landingPaceMs(productId, repoName, new Date(now - WEEK_MS).toISOString()), medianRunOf(productId, repoName, now)]);
  return { paceMs, runMs };
}

/**
 * What the gate on compacting before a rest reads of a wait on a Do's own
 * landing (AFK-7344, AFK-13097): the landings ahead of it while it is
 * queued, null once it runs or has ended, and while it is queued its repo's
 * pace and median run.
 */
export async function landingRest(landingId: string): Promise<Pick<RestTodo, "landingsAhead" | "landingPaceMs" | "landingRunMs">> {
  const landing = await getLanding(landingId);
  if (landing?.state !== "queued") return { landingsAhead: null };
  const [ahead, pace] = await Promise.all([landingsAhead(landing), landingPaceOf(landing.productId, landing.repoName)]);
  return { landingsAhead: ahead, landingPaceMs: pace.paceMs, landingRunMs: pace.runMs };
}
