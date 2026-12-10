import { NextResponse } from "next/server";
import { listPoolMembers, setPool } from "@/lib/store/bound/pools";
import { sightFrom } from "@/lib/access";
import { poolWriteRefusal, usableAccounts } from "@/lib/pool-reach";
import { cardMembers, poolReachOf } from "@/lib/pool-card";
import { isPaidProvider } from "@/lib/domain/clients";
import { noteSettingWrite } from "@/lib/people";
import { proofSessionLevelRefusal } from "@/lib/person-only";
import { readPools, type PoolWorld } from "@/lib/pool-read";
import type { PoolLevel } from "@/lib/domain/clients";
import { parseScopeKey } from "@/lib/roles";
import { nudgeTick } from "@/lib/ready-sweep";
import { passedShown, pickFrom, ruleOrder, weekNow, type PoolMember } from "@/lib/account-pick";
import { monthStart } from "@/lib/limit-share";
import { holdingNow, roomAsk } from "@/lib/room-reading";

export const dynamic = "force-dynamic";

/**
 * A level's Claude account pool (AFK-2754, ADR 0100), at `?scope=all`,
 * `client:<id>` or `product:<id>`: what AFK-2757's pool editor reads and
 * writes.
 *
 * GET answers the pool the level runs on: its own, or the one above it
 * that it uses (`from`), whether its own is in effect (a product's isn't on
 * a hub, while each client's gateway holds one slot), its members in the
 * rule's order (`ruleOrder`, held members in their place), each with its
 * ceiling and week, the account the pick gives new work now, and each
 * member passed over with why and until when. Where a level's own pool is
 * stored but not in effect, `members` are its own, so the editor edits
 * what is stored, while `pick` is the pool in effect's. No credential,
 * path or key is in it.
 *
 * `room` (AFK-12491) is the pick for a new Do of size M with the room kept
 * for the sessions running on each account counted, from the reading the
 * hub's leader keeps: its account, or none where no member fits one; null
 * where no reading stands or the pool isn't in effect. A member ahead of it
 * passed over for its running sessions carries `running`, how many hold
 * room on it. That state is this route's alone: no hold, and no other
 * reader of the pick sees it.
 *
 * `usable` lists the accounts this person may add here: at a client or a
 * product, those in All clients' pool or shared to the client, unless they
 * are Admin at All clients (AFK-3018, `pool-reach.ts`).
 *
 * PUT `{ members: [{ accountId, stopAt? }] }` sets the level's own pool
 * whole, refused (403) for an account the client may not use; `{ members: null }` gives it up, so the level uses the one above.
 * A ceiling (`stopAt`) is a whole percentage, 1–100, and only a
 * subscription's; 100 is none. All clients' pool always holds one account.
 */
export async function GET(req: Request) {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "all");
  if (!scope) return NextResponse.json({ error: "name a scope: all, client:<id> or product:<id>" }, { status: 400 });
  const pools = await readPools();
  const pool = pools.poolOf(scope);
  const pick = pools.pickAt(scope);
  const usable = pick.account ? pick.account.id : null;
  // A level's own pool not in effect (a product's, on a hub) lists its own
  // stored members, each passed over as its own pool's pick would say.
  const members = await cardMembers(pools, scope);
  const passedOf = pool.own && !pool.inEffect ? pickFrom(members, { now: pools.now }).passed : pick.passed;
  const passed = new Map(passedOf.map((p) => [p.accountId, p]));
  const reach = await poolReachOf(sightFrom(req), scope, pools.clientOf);
  const { room, running } = pool.inEffect && pick.account ? await roomKeptOf(pools, scope, pool.members, passed) : { room: null, running: new Map<string, number>() };
  return NextResponse.json({
    scope,
    from: pool.from,
    fromName: pools.nameOf(pool.from),
    own: pool.own,
    inEffect: pool.inEffect,
    whyNot: pool.whyNot,
    members: ruleOrder(members, pools.now).map((m) => {
      const week = weekNow(m.week, pools.now);
      const p = passed.get(m.account.id);
      return {
        accountId: m.account.id,
        name: m.account.name,
        provider: m.account.provider,
        stopAt: isPaidProvider(m.account.provider) ? null : (m.stopAt ?? 100),
        week: week ? { percent: week.utilization * 100, resetsAt: week.resetsAt, ...(m.week?.monthly ? { startsAt: monthStart(week.resetsAt) } : {}) } : null,
        passed: p ? passedShown(p) : null,
        ...(running.has(m.account.id) ? { running: running.get(m.account.id)! } : {}),
      };
    }),
    pick: { accountId: usable, name: pick.account?.name ?? null, backAt: pick.account ? null : pick.backAt },
    room,
    usable: usableAccounts(reach, [...pools.accounts.values()]).map((a) => ({ accountId: a.id, name: a.name, provider: a.provider })),
  });
}

/**
 * The pick for a new Do of size M with room kept (AFK-12491), from the
 * reading the leader keeps, and how many sessions run on each member it
 * passed over for them: usable, and ahead of its account in the order.
 */
async function roomKeptOf(pools: PoolWorld, scope: PoolLevel, members: PoolMember[], passed: Map<string, unknown>) {
  const ask = await roomAsk({ job: "do", size: "M" }, members, pools.now, true);
  const running = new Map<string, number>();
  if (!ask) return { room: null, running };
  const pick = pools.pickAt(scope, { room: ask });
  const holding = holdingNow(pools.now);
  const order = ruleOrder(members, pools.now);
  const at = order.findIndex((m) => m.account.id === pick.account?.id);
  // A paid account is passed over for want of a window, a held one for its hold, never for its running sessions.
  const keptFor = (m: PoolMember) => !isPaidProvider(m.account.provider) && !passed.has(m.account.id);
  for (const m of (at < 0 ? order : order.slice(0, at)).filter(keptFor)) running.set(m.account.id, holding.get(m.account.id) ?? 0);
  for (const [id, n] of running) if (n === 0) running.delete(id);
  return { room: { size: "M", accountId: pick.account?.id ?? null, name: pick.account?.name ?? null }, running };
}

/** The level a write names, or why it is refused: none named, or, for Proof session, any but a product's (AFK-13307). */
function writtenScope(req: Request): NonNullable<ReturnType<typeof parseScopeKey>> | NextResponse {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "all");
  if (!scope) return NextResponse.json({ error: "name a scope: all, client:<id> or product:<id>" }, { status: 400 });
  return proofSessionLevelRefusal(req, scope.kind, "pool") ?? scope;
}

export async function PUT(req: Request) {
  const scope = writtenScope(req);
  if (scope instanceof NextResponse) return scope;
  const body = (await req.json().catch(() => ({}))) as { members?: unknown };
  const members = body.members;
  if (members !== null && !Array.isArray(members)) {
    return NextResponse.json({ error: "members is a list of { accountId, stopAt }, or null for the level above's" }, { status: 400 });
  }
  const write = members === null
    ? null
    : (members as unknown[]).map((m) => {
        const { accountId, stopAt } = (m ?? {}) as { accountId?: unknown; stopAt?: unknown };
        return { accountId: typeof accountId === "string" ? accountId : "", stopAt: typeof stopAt === "number" ? stopAt : stopAt == null ? null : Number.NaN };
      });
  // An account the client may not use (AFK-3018).
  if (scope.kind !== "all") {
    const pools = await readPools();
    const reach = await poolReachOf(sightFrom(req), scope, pools.clientOf);
    const existing = (await listPoolMembers()).filter((r) => r.level.kind !== "all" && r.level.kind === scope.kind && r.level.id === scope.id);
    const refused = poolWriteRefusal(reach, existing, write);
    if (refused) return NextResponse.json({ error: `afk refused this request: ${refused}.` }, { status: 403 });
  }
  try {
    await setPool(scope, write);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`, "pool.update", { members: write });
  const answer = await GET(new Request(req.url, { headers: req.headers }));
  // The sweep once the answer is worked out, so the two never race for the store (AFK-3676).
  nudgeTick();
  return answer;
}
