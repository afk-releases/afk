import { NextResponse } from "next/server";
import { createDesignShare, getDesign, getDesignVersion, listLiveDesignShares } from "@/lib/store/bound/designs";
import { designOriginFor } from "@/lib/design-links";
import { designPort } from "@/lib/design-origin";
import type { DesignShare } from "@/lib/designs";
import { actorFrom } from "@/lib/actor";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const DAY_MS = 24 * 60 * 60_000;

/** A share as the dialog shows it: its link on the design origin as this browser reaches it. */
function row(req: Request, s: DesignShare) {
  const origin = designOriginFor(req.headers, designPort());
  return {
    id: s.id,
    version: s.version,
    url: origin ? `${origin}/s/${s.token}` : null,
    expiresAt: s.expiresAt,
    createdAt: s.createdAt,
    // Who made it (AFK-1036), for the dialog's row.
    createdBy: s.createdBy,
  };
}

/**
 * A design's live share links (AFK-845): neither revoked nor expired. Not
 * memoised: a link's URL depends on how the asking browser reaches afk.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  if (!(await getDesign(id))) return NextResponse.json({ error: "no such design" }, { status: 404 });
  return NextResponse.json(
    { shares: (await listLiveDesignShares(id)).map((s) => row(req, s)) },
    { headers: { "cache-control": "no-store" } },
  );
}

/** Make a share link for one version: `{version, days}`, 30 days unless told otherwise, at most a year. */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const design = await getDesign(id);
  if (!design) return NextResponse.json({ error: "no such design" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { version?: unknown; days?: unknown };
  const version = Number(body.version ?? design.latest);
  if (!Number.isInteger(version) || !(await getDesignVersion(id, version))) {
    return NextResponse.json({ error: `this design has no version ${String(body.version)}` }, { status: 400 });
  }
  const days = body.days === undefined ? 30 : Number(body.days);
  if (!Number.isFinite(days) || days <= 0 || days > 366) {
    return NextResponse.json({ error: "a link lasts from a day to a year" }, { status: 400 });
  }
  const share = await createDesignShare(id, version, new Date(Date.now() + days * DAY_MS).toISOString(), await actorFrom(req));
  return NextResponse.json({ share: row(req, share) }, { status: 201 });
}
