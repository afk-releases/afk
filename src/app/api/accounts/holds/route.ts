import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { readPools } from "@/lib/pool-read";
import { sightFrom } from "@/lib/access";
import { cardMembers, poolReachOf } from "@/lib/pool-card";
import { usableAccounts } from "@/lib/pool-reach";
import type { Account } from "@/lib/domain/clients";
import { peopleWithRoleAt, pickerWarning } from "@/lib/account-holder";
import { keptRoleWorld, parseScopeKey } from "@/lib/roles";
import { PROVIDER_LABEL } from "@/lib/domain/clients";

export const dynamic = "force-dynamic";

/**
 * What a subscription would hold of a scope's work (AFK-1053), for the
 * pool editor at every level (AFK-2757): `?scope=all`, `client:<id>` or
 * `product:<id>`, with no warnings at All clients. The account new work at the
 * scope goes to now (the pick at its pool, AFK-2754, or the pool's first
 * where every member is held), and each account's warning there: null for a
 * paid account, or where its holder is the only person with a role at the
 * scope. Only for the accounts the Claude accounts card shows this reader
 * there (AFK-2032): the members it lists, the accounts its Add menu offers,
 * and the current one.
 */
export async function GET(req: Request) {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope"));
  if (!scope) {
    return NextResponse.json({ error: "name a scope: all, client:<id> or product:<id>" }, { status: 400 });
  }
  const pools = await readPools();
  const current = pools.pickAt(scope).account ?? pools.poolOf(scope).members[0]?.account;
  if (!current) return NextResponse.json({ error: "the scope's pool holds no account" }, { status: 409 });
  // All clients' pool serves whoever owns work with no pool nearer, so no
  // one person's roles judge its members there (AFK-2757's Default pool).
  if (scope.kind === "all") {
    return NextResponse.json({
      current: { id: current.id, name: current.name, provider: PROVIDER_LABEL[current.provider], isDefault: current.isDefault },
      clientId: null,
      warnings: {},
    });
  }
  const product = scope.kind === "product" ? await getProduct(scope.id) : null;
  const people = peopleWithRoleAt(await keptRoleWorld(), scope);
  const warnings: Record<string, string | null> = {};
  const [members, reach] = await Promise.all([cardMembers(pools, scope), poolReachOf(sightFrom(req), scope, pools.clientOf)]);
  const shown = new Map<string, Account>([...members.map((m) => m.account), ...usableAccounts(reach, [...pools.accounts.values()]), current].map((a) => [a.id, a]));
  for (const a of shown.values()) warnings[a.id] = pickerWarning(a, people);
  return NextResponse.json({
    current: { id: current.id, name: current.name, provider: PROVIDER_LABEL[current.provider], isDefault: current.isDefault },
    clientId: product?.clientId ?? (scope.kind === "client" ? scope.id : null),
    warnings,
  });
}
