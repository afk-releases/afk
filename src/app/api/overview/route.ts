import { NextResponse } from "next/server";
import { sharedUpNextCounts } from "@/lib/up-next";
import { hasOwnSight } from "@/lib/access";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { readPools } from "@/lib/pool-read";
import { a11yCheckOf } from "@/lib/store/bound/a11y-checks";
import { openBoardFlags } from "@/lib/store/bound/board-flags";
import { openBrowserFlags } from "@/lib/store/bound/browser-flags";
import { listClients } from "@/lib/store/bound/clients";
import { deliveriesDeliveredSince, latestDeliveries } from "@/lib/store/bound/deliveries";
import { openLandingFlags } from "@/lib/store/bound/landing-flags";
import { checkRunsForLandings, latestSettledLandings } from "@/lib/store/bound/landings";
import { landedWindow } from "@/lib/store/bound/line-speed";
import { listProductNames, listProductsWithContext } from "@/lib/store/bound/products";
import { askedOfTeamCounts } from "@/lib/store/bound/upstream";
import { openRouteFlags } from "@/lib/store/bound/route-readings";
import { getSpendCeiling } from "@/lib/store/bound/spend-ceilings";
import { standingStallSpells } from "@/lib/store/bound/stall-readings";
import { currentQueueStatus } from "@/lib/ready-sweep";
import { liveSessions } from "@/lib/live-sessions";
import { workingSessions } from "@/lib/working";
import { chromeInbox, freshenInboxSummary } from "@/lib/inbox";
import { explorationsWaitingOn } from "@/lib/explorations-waiting";
import { limitStatuses } from "@/lib/limit-status";
import { buildOverview, needsYouItems } from "@/lib/overview-read";
import { liveOverviewMinute } from "@/lib/overview-minute-read";
import { readRoute } from "@/lib/read-memo";
import { readScope, unmatchedScope } from "@/lib/scope-server";
import { TARGETS, afkOf, runningVersion } from "@/lib/route-timings";
import { readQualityTargets } from "@/lib/quality-targets";

export const dynamic = "force-dynamic";

const liveProducts = () => listProductsWithContext("active");

/**
 * Overview's one read (AFK-979): Now, This week and Worth a look at All
 * clients, or at `?client=` or `?product=` as Spend and Metrics take them,
 * and what the scope is made of below. Built from the reads the chrome and
 * the pages already make, so each figure is the one its page shows; This
 * week and the cluster's health are `overview-minute.ts`'s, computed at most
 * once a minute and never on the poll that asks (settled with AFK-974).
 */
const overview = readRoute(async (req: Request) => {
  const params = new URL(req.url).searchParams;
  const read = await readScope(params);
  if ("unmatched" in read) return unmatchedScope(read);
  // A hub person's Needs you is their own (AFK-1040): their Yours and Unclaimed (AFK-13843), and
  // the explorations waiting on them. A Mac's is everything, as before.
  const reader = hasOwnSight(req) ? personIdOf(personFrom(req)) : null;
  // Every pool, read once for this request (AFK-2754): the meters and the holds share it.
  let pools: ReturnType<typeof readPools> | undefined;
  const poolsOnce = () => (pools ??= readPools());
  return NextResponse.json(
    await buildOverview(
      {
        listClients,
        listProductNames,
        landedWindow,
        deliveriesDeliveredSince,
        latestSettledLandings,
        checkRunsForLandings,
        latestDeliveries,
        getSpendCeiling,
        pools: poolsOnce,
        products: liveProducts,
        // As the chrome keeps it (AFK-2107), never read in the request.
        // Its scope's gate holds the reader to a scope they read (`rows: "scope"`), so the sight `itemReaches` reads is the gate's.
        inbox: async () => needsYouItems(await chromeInbox(), reader),
        explorations: async (asking) =>
          (await explorationsWaitingOn(asking)).filter((e) => reader === null || e.to.includes(reader)),
        queue: currentQueueStatus,
        // From the orders every nudge's read shares (AFK-1814), as Activity's Up next is, with the cells read beside them (AFK-7740).
        upNext: sharedUpNextCounts,
        working: async () => await workingSessions(liveSessions.listLive()),
        limits: async () => await limitStatuses(Date.now(), await poolsOnce()),
        routeFlags: openRouteFlags,
        routeProduct: afkOf,
        routeTargets: async (product) => {
          const signed = await readQualityTargets(product.id);
          return signed.ok ? signed.targets : TARGETS;
        },
        a11yCheck: async () => await a11yCheckOf(runningVersion()),
        boardFlags: openBoardFlags,
        stallSpells: standingStallSpells,
        landingFlags: openLandingFlags,
        browserFlags: openBrowserFlags,
        askedOfTeams: askedOfTeamCounts,
        minute: liveOverviewMinute,
      },
      { scope: read.scope },
    ),
  );
}, { memo: true, perPerson: true });

/**
 * Each request first asks for the Inbox's summary to be brought up to date,
 * without waiting for it, as `/api/status`'s does (AFK-1806): Needs you
 * stands on the summary, so a write the Inbox reads would otherwise go
 * unnoticed until something else read it.
 */
export const GET: typeof overview = async (...args) => {
  void freshenInboxSummary();
  return await overview(...args);
};
