import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { rollupSpend } from "@/lib/store/bound/spend";
import { dayStart } from "@/lib/board-calendar";
import { listRoleSessions, listRolesSessions, type RoleSessionsPage } from "@/lib/explorations";
import { ROLE_JOBS } from "@/lib/domain/jobs";
import { type RoleSessionsPayload } from "@/lib/domain/role-pages";
import { isRoleJob } from "@/lib/domain/sessions";
import { readRoute } from "@/lib/read-memo";
import { explorationFor } from "@/lib/ref-sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Each switched-on role's sessions on this product (AFK-701): what a role's
 * tab lists under Sessions and opens in place, and what lights a ring on the
 * tab while one is live. Today's total is the role's own turns since the
 * board's midnight (`dayStart`), cut by job, so a session that started
 * yesterday counts only what it spent today. Every page is priced by the
 * sessions it lists, all in one read (`listRolesSessions`, AFK-2961).
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // One role's older sessions, a page at a time (AFK-724): `role=` and `before=`.
  const search = new URL(req.url).searchParams;
  const one = search.get("role");
  if (one !== null) {
    if (!isRoleJob(one) || !product.rolesOn.includes(one)) {
      return NextResponse.json({ error: `${one} is not switched on for this product` }, { status: 400 });
    }
    return NextResponse.json(await listRoleSessions(id, one, search));
  }
  const today = await rollupSpend({
    productId: id,
    from: dayStart(new Date()).toISOString(),
    by: ["job"],
    source: "session",
  });
  const roles = ROLE_JOBS.filter((r) => product.rolesOn.includes(r));
  const pages = await listRolesSessions(id, roles.map((role) => ({ role })));
  const payload: RoleSessionsPayload = {
    roles: roles.map((role, i) => ({
      role,
      ...pages[i],
      todayUsd: today.find((b) => b.job === role)?.costUsd ?? 0,
    })),
  };
  return NextResponse.json(payload);
}, {
  memo: true,
  // Each role session's row names what it filed and was woken by, on any product (AFK-2033).
  sight: (body: RoleSessionsPayload | RoleSessionsPage, sight) =>
    "roles" in body
      ? { roles: body.roles.map((r) => ({ ...r, sessions: r.sessions.map((s) => explorationFor(s, sight)) })) }
      : { ...body, sessions: body.sessions.map((s) => explorationFor(s, sight)) },
});
