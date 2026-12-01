import { NextResponse } from "next/server";
import { createDoc, policyDocsFor, updateDoc } from "@/lib/store/bound/docs";
import { getProduct } from "@/lib/store/bound/products";
import { getSetting } from "@/lib/store/bound/settings";
import { SEED_STAMP_KEY } from "@/lib/hub-seed-keep";
import { STANDARD_COPY_TITLE, unsealedStandardRefusal } from "@/lib/gateway/environment-driver";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A replay fixture product's Verification standard (AFK-11905, the Security
 * standard's *Staging, promotion and rollback*): the one document a board
 * takes this way, and only afk's own, as `copy_for_replay` vetted it, under
 * the hub's seal of the standard over exactly this text. It writes the
 * product's tech-lead-owned Verification standard, or replaces it, so a
 * replay's Verify judges against it, and refuses a board whose store holds
 * no fixture seed's stamp, its own record that every client on it is a
 * fixture. No other route takes a document from a proof's steps.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!await getSetting(SEED_STAMP_KEY)) {
    return NextResponse.json({ error: "a copy of afk's Verification standard goes only to a fixture product, and this board's store holds no fixture seed's stamp" }, { status: 403 });
  }
  const body = await req.json().catch(() => ({}));
  const content = typeof body.content === "string" ? body.content : "";
  const refused = unsealedStandardRefusal(content, body.seal);
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  const held = (await policyDocsFor(id)).find((p) => p.roleJob === "tech_lead" && p.title.toLowerCase() === STANDARD_COPY_TITLE.toLowerCase());
  const doc = held ? await updateDoc(held.id, { content }) : await createDoc({ productId: id, roleJob: "tech_lead" }, STANDARD_COPY_TITLE, content);
  if (!doc) return NextResponse.json({ error: "the Verification standard moved while it was written: send it again" }, { status: 409 });
  return NextResponse.json({ doc: { id: doc.id, title: doc.title } }, { status: held ? 200 : 201 });
}
