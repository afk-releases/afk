import { NextResponse } from "next/server";
import { getProduct } from "@/lib/store/bound/products";
import { pushRepo, refreshWorkspaceCounts } from "@/lib/product-workspace";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Push one repo that has been holding its commits — the Push button on the
 * Overview's repo row, and the only thing in the app that talks to a forge.
 *
 * A POST on its own path rather than another verb on ../repos: that route
 * writes rows, and this reaches over the network to a checkout on disk. They
 * fail in different ways and take different times.
 *
 * It pushes by the lander's routes, as afk's App or an *Another host* entry
 * where either reaches the repo (AFK-7571), and a refusal comes back at 400
 * in words the client shows unchanged, naming the Terminal route where afk
 * can't push. The push is not retried, rebased or forced: main having moved
 * under the checkout is a session's problem to resolve with the working tree
 * in front of it, and a button that quietly rewrote history in a checkout
 * several sessions share would be the most expensive kind of convenience.
 *
 * The fresh count rides the reply so the row settles without waiting for the
 * next poll — and after a partial success (a push that sent some refs and
 * failed on others) it is the count, not the outcome flag, that is true. The
 * kept counts are read again first (AFK-2962), so the next look shows it too.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const { repo } = await req.json();
  if (typeof repo !== "string" || !repo.trim()) {
    return NextResponse.json({ error: "repo is required" }, { status: 400 });
  }
  const result = await pushRepo(product, repo);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json({ pushed: result.pushed, unpushed: await refreshWorkspaceCounts(product.id) });
}
