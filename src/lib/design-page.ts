import { headers } from "next/headers";
import { listClients } from "./store/bound/clients";
import { getDesign, getDesignVersion, hasDesignPdf, listDesignVersions } from "./store/bound/designs";
import { getTodo, listProductNames } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { designOriginFor, mintDesignToken, VIEW_TOKEN_MS } from "./design-links";
import { sightFrom } from "./sight-header";
import { scopeOfDesign } from "./scope-of";
import { may } from "./sight";
import { designPort } from "./design-origin";
import type { DesignMeta, Manifest } from "./designs";
import type { Scope } from "./scope";
import { sessionScope } from "./scope-server";

/**
 * What the board's design pages render (AFK-845): the design, the version on
 * screen, where it is owned and who drew it, and a signed token for the
 * design origin, minted here for the signed-in viewer the page is being
 * rendered for. Server-side, so the token never travels by an API route.
 */
export interface DesignPageData {
  id: string;
  title: string;
  version: number;
  latest: number;
  versions: { version: number; note: string; createdAt: string }[];
  note: string;
  manifest: Manifest;
  /** Where the design's frames load from: `<origin>/d/<token>/`. Null where the origin is not up. */
  base: string | null;
  owner: { label: string; ref?: string; href: string | null };
  /**
   * The session that published this version, linked so a redraw is one
   * message away; null where it is the session that owns the design, which
   * the owner already names.
   */
  drawnBy: { title: string; href: string } | null;
  /**
   * Where its back goes when it was arrived at cold (AFK-984): the todo's or
   * epic's page, the exploration that drew a draft, or the Docs of the
   * product or client it is listed under; Overview at All where its owner is
   * gone.
   */
  parent: { href: string; label: string };
  scope: Scope | null;
  /** Where this version's PDF downloads from (AFK-973); null where it has none. */
  pdf: string | null;
}

async function productScopeById(productId: string): Promise<Scope | null> {
  const product = (await listProductNames()).find((p) => p.id === productId);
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

const NO_OWNER = { href: "/", label: "Overview" };

async function ownerOf(
  d: DesignMeta,
): Promise<{ owner: DesignPageData["owner"]; scope: Scope | null; parent: DesignPageData["parent"] }> {
  if (d.todoId) {
    const todo = await getTodo(d.todoId);
    return {
      owner: { label: todo?.title ?? "a todo", ref: todo?.ref, href: todo ? `/todos/${encodeURIComponent(todo.ref)}` : null },
      scope: todo ? await productScopeById(todo.productId) : null,
      parent: todo ? { href: `/todos/${encodeURIComponent(todo.ref)}`, label: todo.ref } : NO_OWNER,
    };
  }
  if (d.productId) {
    const scope = await productScopeById(d.productId);
    return {
      owner: { label: scope?.kind === "product" ? scope.name : "a product", href: scope?.kind === "product" ? `/p/${encodeURIComponent(scope.slug)}` : null },
      scope,
      parent: scope?.kind === "product" ? { href: `/p/${encodeURIComponent(scope.slug)}/docs`, label: "Docs" } : NO_OWNER,
    };
  }
  if (d.clientId) {
    const client = (await listClients()).find((c) => c.id === d.clientId);
    return {
      owner: { label: client?.name ?? "a client", href: client ? `/c/${encodeURIComponent(client.slug)}` : null },
      scope: client ? { kind: "client", id: client.id, slug: client.slug, name: client.name } : null,
      parent: client ? { href: `/c/${encodeURIComponent(client.slug)}/docs`, label: "Docs" } : NO_OWNER,
    };
  }
  const session = d.sessionId ? await getSession(d.sessionId) : null;
  return {
    // A draft is named once: its session's ref where it has one, its title
    // where it has none, and "(draft)" after either (AFK-846) — or "(plan)",
    // where the session made it its plan (AFK-1318).
    owner: {
      label: session ? `${session.ref ? "" : session.title} (${d.plan ? "plan" : "draft"})`.trimStart() : "a session",
      ref: session?.ref ?? undefined,
      href: session ? `/sessions/${encodeURIComponent(session.id)}` : null,
    },
    scope: session ? await sessionScope(session) : null,
    parent: session ? { href: `/sessions/${encodeURIComponent(session.id)}`, label: session.ref ?? session.title } : NO_OWNER,
  };
}

/** The page's data, or null where there is no such design or version. */
export async function loadDesignPage(id: string, asked?: number): Promise<DesignPageData | null> {
  const design = await getDesign(id);
  if (!design) return null;
  // A board's token is minted only for someone who reads the design's owner
  // (AFK-1039): to anyone else, there is no such design.
  const readAt = await scopeOfDesign(design.id);
  if (readAt && !may(sightFrom(await headers()), "read", readAt)) return null;
  const version = await getDesignVersion(design.id, asked);
  if (!version) return null;
  const [{ owner, scope, parent }, versions, pdf] = await Promise.all([
    ownerOf(design),
    listDesignVersions(design.id),
    hasDesignPdf(design.id, version.version),
  ]);
  const drawer = version.sessionId ? await getSession(version.sessionId) : null;
  const origin = designOriginFor(await headers(), designPort());
  const token = mintDesignToken({ designId: design.id, version: version.version, expires: Date.now() + VIEW_TOKEN_MS });
  return {
    id: design.id,
    title: version.manifest.title,
    version: version.version,
    latest: design.latest,
    versions: versions.map((v) => ({ version: v.version, note: v.note, createdAt: v.createdAt })),
    note: version.note,
    manifest: version.manifest,
    base: origin ? `${origin}/d/${token}/` : null,
    owner,
    // Named apart only where the drawer is not the owner it would repeat.
    drawnBy:
      drawer && drawer.id !== design.sessionId
        ? { title: drawer.ref ? `${drawer.ref} ${drawer.title}` : drawer.title, href: `/sessions/${encodeURIComponent(drawer.id)}` }
        : null,
    parent,
    scope,
    pdf: pdf ? `/api/designs/${encodeURIComponent(design.id)}/pdf/${version.version}` : null,
  };
}

/** `?v=3` as a version, or undefined for the latest. */
export function versionParam(v: string | string[] | undefined): number | undefined {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
