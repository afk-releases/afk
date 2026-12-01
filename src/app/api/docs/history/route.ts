import { NextResponse } from "next/server";
import { getDoc } from "@/lib/store/bound/docs";
import { latestDocVersion, listDocVersions } from "@/lib/store/bound/doc-versions";
import { readRoute } from "@/lib/read-memo";
import { historyRows, rowFor, seesVersion } from "@/lib/doc-history-view";
import type { DocHistoryPage } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

/** How many versions a page lists, as `doc_history` lists them. */
const PAGE = 20;

/**
 * A document's History tab (AFK-1974): its versions, newest first, 20 at a
 * time, `before` a version number for the page before. Gated at the
 * document as it stands; each reader is sent only the versions written at
 * a scope they hold a role at. A deleted document isn't on any screen, so
 * it is a 404 here, as on `/api/docs/doc`.
 */
export const GET = readRoute(async (req: Request) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  const raw = url.searchParams.get("before");
  const before = raw === null ? undefined : Number(raw);
  if (before !== undefined && !Number.isInteger(before)) return NextResponse.json({ error: "before is a version number" }, { status: 400 });
  const doc = await getDoc(id);
  if (!doc) return NextResponse.json({ error: "not found" }, { status: 404 });
  const [latest, page] = await Promise.all([latestDocVersion(id), listDocVersions(id, { before, limit: PAGE })]);
  const last = page.versions[page.versions.length - 1];
  const body: DocHistoryPage = {
    count: latest?.version ?? 0,
    versions: await historyRows(page.versions),
    next: page.more && last ? last.version : null,
  };
  return NextResponse.json(body);
}, {
  // Every open document reads its first page on each nudge, for its tab's
  // count: remembered per URL, since all it reads is the store, and cut per
  // reader after.
  memo: true,
  sight: (body: DocHistoryPage, sight) => ({
    ...body,
    versions: body.versions.filter((v) => seesVersion(v, sight)).map((v) => rowFor(v, sight)),
  }),
});
