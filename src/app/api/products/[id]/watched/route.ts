import { NextResponse } from "next/server";
import { listAlertGroupStates, listAlertSources } from "@/lib/store/bound/alert-poll";
import { credentialsForProductJob } from "@/lib/store/bound/credentials";
import { listPlaceProbes } from "@/lib/store/bound/place-readings";
import { getProduct } from "@/lib/store/bound/products";
import { platformOpsWorld, readOpsPolicy } from "@/lib/ops-wakes";
import { watchedPlaces } from "@/lib/watched-places";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * What watches each place the product serves people from (AFK-2877), as
 * the ops manager's page shows it: each place its accepted Ops policy names
 * with `serves:`, afk's probe of it and the alert sources tied to it, and
 * the sources tied to none. Not memoised: the probe clock's writes, once a
 * minute, are quiet.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!(await getProduct(id))) return NextResponse.json({ error: "no such product" }, { status: 404 });
  const [policy, sources, groups, probes, forPoll, forManager] = await Promise.all([
    readOpsPolicy(id, platformOpsWorld),
    listAlertSources(id),
    listAlertGroupStates(id),
    listPlaceProbes(id),
    credentialsForProductJob(id, "alert_poll"),
    credentialsForProductJob(id, "ops_manager"),
  ]);
  // The variables the poll can read a source with, by name alone: no value is read here.
  const cardVars = new Set([...forPoll, ...forManager].map((c) => c.envVar));
  return NextResponse.json(watchedPlaces({ accepted: policy.status === "accepted", schedule: policy.schedule, sources, groups, probes, cardVars }));
});
