import { headers } from "next/headers";
import { notFound, permanentRedirect } from "next/navigation";
import { seesClient, seesProduct } from "./sight";
import { sightFrom } from "./sight-header";
import { listClients } from "./store/bound/clients";
import { getTodo, listProductNames } from "./store/bound/products";
import type { HarnessSession } from "./domain/sessions";
import type { PageScope, Scope, ScopedPage } from "./scope";

export { ALL_SCOPE, type PageScope } from "./scope";

/**
 * A `/c/<slug>/…` path's scope; a slug that names no client is a 404. For a
 * person whose roles are only at the client's products, the products they
 * hold alone (AFK-14294), so the client's Inbox and its reads name no
 * product of the client they can't read; the gate lets such a person reach
 * no other client page.
 */
export async function clientScope(slug: string): Promise<PageScope> {
  const client = (await listClients()).find((c) => c.slug === slug);
  if (!client) notFound();
  const sight = sightFrom(await headers());
  const products = (await listProductNames()).filter((p) => p.clientId === client.id && p.status === "active");
  return {
    scope: { kind: "client", id: client.id, slug: client.slug, name: client.name },
    productIds: products.map((p) => p.id).filter((id) => seesClient(sight, client.id) || seesProduct(sight, id)),
  };
}

/**
 * A `/p/<slug>/…` path's scope; a slug that names no product is a 404. An
 * archived product still has its paths: the switcher just doesn't list it.
 */
export async function productScope(slug: string): Promise<PageScope> {
  const product = (await listProductNames()).find((p) => p.slug === slug);
  if (!product) notFound();
  const client = (await listClients()).find((c) => c.id === product.clientId);
  return {
    scope: {
      kind: "product",
      id: product.id,
      slug: product.slug,
      name: product.name,
      clientId: product.clientId,
      clientName: client?.name ?? "",
    },
    productIds: [product.id],
  };
}

/**
 * A session's owner as a scope (AFK-831): the product a todo or product
 * session is on, or the client a client-wide exploration is on. What its
 * own page moves the switcher to. Null where the owner is gone.
 */
export async function sessionScope(session: HarnessSession): Promise<Scope | null> {
  if (session.altitude === "client") {
    const client = (await listClients()).find((c) => c.id === session.attachId);
    return client ? { kind: "client", id: client.id, slug: client.slug, name: client.name } : null;
  }
  const productId = session.altitude === "product" ? session.attachId : (await getTodo(session.attachId))?.productId;
  const product = productId ? (await listProductNames()).find((p) => p.id === productId) : undefined;
  if (!product) return null;
  const client = (await listClients()).find((c) => c.id === product.clientId);
  return {
    kind: "product",
    id: product.id,
    slug: product.slug,
    name: product.name,
    clientId: product.clientId,
    clientName: client?.name ?? "",
  };
}

/** A scope a read names, as `readScope` resolves it. */
export interface ReadScope {
  kind: "client" | "product";
  name: string;
  clientId: string;
  productIds: string[];
}

/**
 * The scope a read names (AFK-830): `?client=<id>`, meaning that client's
 * live products, or `?product=<id>`, meaning the one; `scope` is null at All,
 * where neither is named. Read only where one is named, so All costs no
 * more than it did.
 *
 * Each is read by id or slug, exactly as the gate's `decide` resolves it
 * (`scope-of.ts`), so the scope a route reads is the one the gate checked
 * (AFK-1156). A value that names nothing, or names several (`a,b`, which the
 * gate checks one by one), is `unmatched`: the route refuses it, and never
 * widens it to All clients or narrows it to the part that matched.
 */
export async function readScope(params: URLSearchParams): Promise<{ scope: ReadScope | null } | { unmatched: string }> {
  const clientKey = params.get("client");
  const productKey = params.get("product");
  if (!clientKey && !productKey) return { scope: null };
  const products = await listProductNames();
  if (productKey) {
    const product = productKey.includes(",")
      ? undefined
      : (products.find((p) => p.id === productKey) ?? products.find((p) => p.slug === productKey));
    if (!product) return { unmatched: `product ${productKey}` };
    return { scope: { kind: "product", name: product.name, clientId: product.clientId, productIds: [product.id] } };
  }
  const clients = await listClients();
  const client = clientKey!.includes(",")
    ? undefined
    : (clients.find((c) => c.id === clientKey) ?? clients.find((c) => c.slug === clientKey));
  if (!client) return { unmatched: `client ${clientKey}` };
  return {
    scope: {
      kind: "client",
      name: client.name,
      clientId: client.id,
      productIds: products.filter((p) => p.clientId === client.id && p.status === "active").map((p) => p.id),
    },
  };
}

/** What a route sends for a scope its read names but `readScope` can't resolve. */
export function unmatchedScope(read: { unmatched: string }): Response {
  return Response.json({ error: `afk has no ${read.unmatched}` }, { status: 404 });
}

type Search = Record<string, string | string[] | undefined>;

/**
 * The global pages' old `?product=` and `?client=` links (AFK-829), from
 * pushes already sent and from prose: redirected, permanently, to the scoped
 * path. One product goes to its own; several, to their client where they
 * share one, else to All; a client to its own. Every other parameter rides
 * along. Nothing happens where neither is present.
 */
export async function redirectOldScope(page: ScopedPage, search: Search): Promise<void> {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(",") : (v ?? ""));
  const productIds = one(search.product).split(",").filter(Boolean);
  const clientIds = one(search.client).split(",").filter(Boolean);
  if (search.product === undefined && search.client === undefined) return;
  const rest = new URLSearchParams();
  for (const [name, value] of Object.entries(search)) {
    if (name === "product" || name === "client") continue;
    for (const v of Array.isArray(value) ? value : [value ?? ""]) rest.append(name, v);
  }
  const query = rest.size > 0 ? `?${rest}` : "";
  const [products, clients] = await Promise.all([listProductNames(), listClients()]);
  const named = products.filter((p) => productIds.includes(p.id));
  const owners = new Set([...named.map((p) => p.clientId), ...clientIds]);
  let path = `/${page}`;
  if (named.length === 1 && clientIds.length === 0) {
    path = `/p/${encodeURIComponent(named[0].slug)}/${page}`;
  } else if (owners.size === 1) {
    const client = clients.find((c) => owners.has(c.id));
    if (client) path = `/c/${encodeURIComponent(client.slug)}/${page}`;
  }
  permanentRedirect(`${path}${query}`);
}

/** A ref's product as the sidebar's scope, with its client named; null where it has gone (AFK-833, AFK-3454). */
export async function refScope(productId: string): Promise<Extract<Scope, { kind: "product" }> | null> {
  const [products, clients] = await Promise.all([listProductNames(), listClients()]);
  const product = products.find((p) => p.id === productId);
  return product
    ? {
        kind: "product",
        id: product.id,
        slug: product.slug,
        name: product.name,
        clientId: product.clientId,
        clientName: clients.find((c) => c.id === product.clientId)?.name ?? "",
      }
    : null;
}
