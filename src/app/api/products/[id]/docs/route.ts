import { NextResponse } from "next/server";
import { listDocsFor } from "@/lib/store/bound/docs";
import { getProduct } from "@/lib/store/bound/products";
import { readRoute } from "@/lib/read-memo";
import { hiddenSessions } from "@/lib/ref-sight";
import type { Sight } from "@/lib/sight";
import type { DocMeta } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** The product page's Docs tab (AFK-724): its document tree, metadata only. */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json({ docs: await listDocsFor({ productId: id }) });
}, { memo: true, sight: docsFor });

/** The tree as one person may see it (AFK-3785): a document a session they can't see wrote keeps no id of it. */
async function docsFor(body: { docs?: DocMeta[] }, sight: Sight): Promise<{ docs?: DocMeta[] }> {
  if (!body.docs) return body;
  const hidden = await hiddenSessions(body.docs.map((d) => d.creatorSessionId), sight);
  if (hidden.size === 0) return body;
  return { ...body, docs: body.docs.map((d) => (d.creatorSessionId && hidden.has(d.creatorSessionId) ? { ...d, creatorSessionId: null } : d)) };
}
