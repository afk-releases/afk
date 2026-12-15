import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { getClient } from "@/lib/store/bound/clients";
import { getProduct, setProductStatus, todoPrefixFor, updateProduct } from "@/lib/store/bound/products";
import { keptCommitsSinceArchPass, keptUnpushed } from "@/lib/product-workspace";
import { foreignCommitsSince } from "@/lib/store/bound/foreign-commits";
import { environmentDeclaration } from "@/lib/environments/view";
import { spendCeilingFor } from "@/lib/spend-ceiling";
import { type ProductDetail, type ProductSpendCeiling } from "@/lib/domain/route-contracts";
import type { NotLandedCommits } from "@/lib/domain/products";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A product's Overview and its header (AFK-834). Docs and Todos read their
 * own rows — `./docs`, `./todos` — on their own pages (AFK-724), so a
 * refetch here never carries every todo the product has ever had.
 *
 * The two git counts are kept by what their git reads (`keptUnpushed`, rule
 * 2.14), so a look forks nothing while no repo has moved. The commits afk
 * didn't land (AFK-10413) are read only for a repo landing through pull
 * requests, so a product with none reads nothing more.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // Independent reads run together (AFK-721).
  const [
    ceiling,
    client,
    commitsSince,
    unpushed,
    todoPrefix,
    notLanded,
    environment,
  ] = await Promise.all([
    spendCeilingFor(product.id),
    getClient(product.clientId),
    keptCommitsSinceArchPass(product),
    keptUnpushed(product),
    todoPrefixFor(product.id),
    notLandedOf(product),
    environmentDeclaration(product),
  ]);
  const spendCeiling: ProductSpendCeiling = {
    capUsd: ceiling?.capUsd ?? null,
    currentReadingUsd: ceiling?.readingUsd ?? null,
    firedCount: ceiling?.firedCount ?? 0,
  };
  const detail: ProductDetail = {
    product,
    client,
    commitsSinceArchPass: commitsSince,
    unpushed,
    ...(Object.keys(notLanded).length > 0 ? { notLanded } : {}),
    environment,
    todoPrefix,
    spendCeiling,
  };
  return NextResponse.json(detail);
}, { memo: true });

/** How long the repo chip's popover looks back for commits afk didn't land (the plan's words, AFK-10413). */
const NOT_LANDED_DAYS = 30;

/** Each repo landing through pull requests, its commits afk didn't land in the last 30 days. */
async function notLandedOf(product: ProductDetail["product"]): Promise<Record<string, NotLandedCommits>> {
  const repos = product.repos.filter((r) => r.pullRequests);
  const since = new Date(Date.now() - NOT_LANDED_DAYS * 86_400_000).toISOString();
  const read = await Promise.all(repos.map(async (r) => [r.name, await foreignCommitsSince(product.id, r.name, since)] as const));
  return Object.fromEntries(read);
}

/**
 * Human-facing CRUD; archiving and restoring are explicit acts. The remote,
 * the PR gate and the run are not here at all: they belong to a repo, and are
 * written through POST/PATCH on ./repos. Neither is the slug — it names a
 * directory holding live checkouts, so it is frozen at creation.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json();
  // Moving a product to another client takes an Admin there too (AFK-1039).
  if (typeof body.clientId === "string") {
    const refused = refusal(req, "admin", { kind: "client", id: body.clientId }, "the client it would move to");
    if (refused) return refused;
  }
  let product: Awaited<ReturnType<typeof updateProduct>>;
  const changes: Parameters<typeof updateProduct>[1] = {
      name: typeof body.name === "string" ? body.name.trim() : undefined,
      ask: typeof body.ask === "string" ? body.ask : undefined,
      icon: typeof body.icon === "string" ? body.icon : undefined,
      clientId: typeof body.clientId === "string" ? body.clientId : undefined,
      todoPrefix: typeof body.todoPrefix === "string" ? body.todoPrefix.trim() : undefined,
      archPassIntervalDays:
        body.archPassIntervalDays === null || typeof body.archPassIntervalDays === "number"
          ? body.archPassIntervalDays
          : undefined,
      archPassIntervalCommits:
        body.archPassIntervalCommits === null || typeof body.archPassIntervalCommits === "number"
          ? body.archPassIntervalCommits
          : undefined,
      uxPassIntervalDays:
        body.uxPassIntervalDays === null || typeof body.uxPassIntervalDays === "number"
          ? body.uxPassIntervalDays
          : undefined,
      securityPassIntervalDays:
        body.securityPassIntervalDays === null || typeof body.securityPassIntervalDays === "number"
          ? body.securityPassIntervalDays
          : undefined,
      operationsPassIntervalDays:
        body.operationsPassIntervalDays === null || typeof body.operationsPassIntervalDays === "number"
          ? body.operationsPassIntervalDays
          : undefined,
  };
  try {
    product = await updateProduct(id, changes);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  if (body.status === "active" || body.status === "archived") {
    product = await setProductStatus(id, body.status);
  }
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, `product:${id}`, "product.update", {
    ...changes,
    status: body.status === "active" || body.status === "archived" ? body.status : undefined,
  });
  return NextResponse.json({ product });
}
