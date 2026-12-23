import { NextResponse } from "next/server";
import { treeAndArtefactsFor } from "@/lib/store/bound/docs";
import { artefactSourcesOf } from "@/lib/store/bound/doc-versions";
import { getProduct } from "@/lib/store/bound/products";
import { readRoute } from "@/lib/read-memo";
import { hiddenSessions } from "@/lib/ref-sight";
import type { Sight } from "@/lib/sight";
import { sourcesChanged, type DocMeta } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The product page's Docs tab (AFK-724): its document tree, metadata only,
 * and its artefacts apart from the tree (AFK-14482), for the tree column's
 * Artefacts section, each marked `sourcesChanged` where a source has moved
 * on since its newest version drew on it (AFK-14943): one read more, and
 * only where the product holds artefacts.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const { docs, artefacts } = await treeAndArtefactsFor(id);
  return NextResponse.json({ docs, artefacts: await markedArtefacts(artefacts) });
}, { memo: true, sight: docsFor });

/** Each artefact with `sourcesChanged` where its newest version's sources say so (AFK-14943). */
async function markedArtefacts(artefacts: DocMeta[]): Promise<DocMeta[]> {
  if (artefacts.length === 0) return artefacts;
  const sources = await artefactSourcesOf(artefacts.map((a) => a.id));
  return artefacts.map((a) => (sourcesChanged(sources.get(a.id) ?? []) ? { ...a, sourcesChanged: true as const } : a));
}

/** The tree as one person may see it (AFK-3785): a document a session they can't see wrote keeps no id of it. */
async function docsFor(body: { docs?: DocMeta[]; artefacts?: DocMeta[] }, sight: Sight): Promise<{ docs?: DocMeta[]; artefacts?: DocMeta[] }> {
  if (!body.docs) return body;
  const all = [...body.docs, ...(body.artefacts ?? [])];
  const hidden = await hiddenSessions(all.map((d) => d.creatorSessionId), sight);
  if (hidden.size === 0) return body;
  const cut = (ds: DocMeta[]) => ds.map((d) => (d.creatorSessionId && hidden.has(d.creatorSessionId) ? { ...d, creatorSessionId: null } : d));
  return { ...body, docs: cut(body.docs), ...(body.artefacts ? { artefacts: cut(body.artefacts) } : {}) };
}
