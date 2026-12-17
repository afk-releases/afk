import { NextResponse } from "next/server";
import { getClient } from "@/lib/store/bound/clients";
import { listProducts, listProductsWithContext, todosByIds } from "@/lib/store/bound/products";
import { sessionsByIds } from "@/lib/store/bound/sessions";
import { createProductWithWorkspace, type StartingRepo } from "@/lib/product-workspace";
import { kickOffArchitect } from "@/lib/architect";
import { liveSessions } from "@/lib/live-sessions";
import { liveStatus } from "@/lib/live-status";
import type { Product, ProductIndexRow } from "@/lib/domain/products";
import type { HarnessSession } from "@/lib/domain/sessions";
import { readRoute } from "@/lib/read-memo";
import { refusal } from "@/lib/access";
import { adminAll, seesProduct, type Sight } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { checkClientUse, readUseInput, syncExpiries, useConnection } from "@/lib/connections/connect";
import { ConnectionRefused } from "@/lib/connections/types";
import { noteSettingWrite } from "@/lib/people";
import { driverConnectionsRefusal } from "@/lib/person-only";
import { kickOffWorkingAgreement } from "@/lib/working-agreement-draft";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Every product, whatever its status: the landing page shows the live ones
 * under each client heading and counts the archived, and a page that showed
 * only some and then explained the omission in prose would be a missing
 * control rather than a decision.
 *
 * Runs and live sessions ride along per product — "running" and "1 session"
 * are two of the facts the page is actually scanned for, and neither is
 * derivable from the row. Both are in-memory reads of this instance
 * (TODO-19), so they cost a map rather than a query.
 */
export const GET = readRoute(async () => {
  // Live sessions from the manager's map and their rows in one read
  // (AFK-721), where each product read every session it had ever had.
  const [products, live] = await Promise.all([listProductsWithContext(), liveSessionRows()]);
  const working = await liveStatus.withLiveStatus(live);
  const count = new Map<string, number>();
  const todoProduct = await todosByIds(working.filter((s) => s.altitude === "todo").map((s) => s.attachId));
  for (const s of working) {
    if (s.status === "ended" || s.status === "error") continue;
    const productId = s.altitude === "product" ? s.attachId : s.altitude === "todo" ? todoProduct.get(s.attachId)?.productId : undefined;
    if (productId) count.set(productId, (count.get(productId) ?? 0) + 1);
  }
  const rows: ProductIndexRow[] = products.map((p) => ({
    ...p,
    // Live in the sense the session manager means it: sessions never reach
    // `ended` on their own (TODO-56), so a count from stored status alone
    // would report every session ever started as still working.
    liveSessions: count.get(p.id) ?? 0,
  }));
  return NextResponse.json({ products: rows });
}, { memo: true, sight: (body: { products: ProductIndexRow[] }, sight: Sight) => ({ products: body.products.filter((p) => seesProduct(sight, p.id)) }) });

/** The rows of every session in the manager's live map, in one read. */
async function liveSessionRows(): Promise<HarnessSession[]> {
  return [...(await sessionsByIds(liveSessions.listLive().map((s) => s.id))).values()];
}

/**
 * Create a product and scaffold its workspace — the hand-made route; sessions
 * do the same through `create_product`. Slow by nature: the scaffold is a
 * `git init` (or a clone) on disk, and returning before it exists would hand
 * back a product with nowhere to work.
 *
 * `repos` is the tool's list, in the same shape the repo route takes one
 * (`{ name, url? }`): absent is the scaffold, `[]` is none
 * (AFK-17). The form sends none of it.
 *
 * An unmanaged product's `connections` (AFK-2649, AFK-9810) are *Where it
 * lives*: for its code host, which it must have, and its tracker and wiki
 * where the form names them, one of the client's connections and the place
 * inside it (`{ connectionId, kind, place, public? }`). Every one is checked
 * before anything is made, so a refused row makes nothing. A driver sends
 * none (`driverConnectionsRefusal`, AFK-12989).
 */
export async function POST(req: Request) {
  const body = await req.json();
  const made = await readNewProduct(req, body);
  if (made instanceof Response) return made;
  const { name, ask, clientId, managed, uses, fixtures } = made;
  try {
    const product = await createProductWithWorkspace(name, {
      ask,
      clientId,
      repos: body.repos,
      managed,
      ...teamIdOf(body),
      kickOff: kickOffArchitect,
    });
    const connectionsError = await useEach(req, product, uses, fixtures);
    // A lapsing connection with no use yet serves every product of its client, this one now too.
    if (uses.length === 0) await syncExpiries(clientId, [product.id]).catch((e) => log.warn("products", `the expiry register for ${product.name} wasn't brought up to date: ${(e as Error).message}`));
    // Its ops manager drafts the Working agreement from where it lives, unattended (AFK-2654).
    if (!managed) {
      void kickOffWorkingAgreement(product.id).catch((e) => log.error("products", `drafting ${product.name}'s Working agreement failed to start: ${e instanceof Error ? e.message : String(e)}`));
    }
    return NextResponse.json({ product, ...(connectionsError ? { connectionsError } : {}) }, { status: 201 });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 400 },
    );
  }
}

type Use = ReturnType<typeof readUseInput>;

/** A new product as the body names it, everything checked before anything is made; or the answer refusing it. */
async function readNewProduct(req: Request, body: Record<string, unknown>): Promise<Response | { name: string; ask: string; clientId: string; managed: boolean; uses: Use[]; fixtures: boolean }> {
  const fields = readFields(body);
  if (fields instanceof Response) return fields;
  const refused = await makerRefusal(req, fields.name, fields.clientId, body.connections);
  if (refused) return refused;
  const uses = readUses(body.connections, fields.managed);
  if (uses instanceof Response) return uses;
  // Plain HTTP to this machine, for a fixture, is an Admin at All clients' to name (AFK-9786).
  const fixtures = adminAll(sightFrom(req));
  return (await usesRefusal(fields.clientId, uses, fixtures)) ?? reposRefusal(body.repos) ?? { ...fields, uses, fixtures };
}

/** The product's name, ask, client and who runs it (AFK-2647: afk unless the form says another team does). */
function readFields(body: Record<string, unknown>): Response | { name: string; ask: string; clientId: string; managed: boolean } {
  const name = text(body.name);
  const clientId = text(body.clientId) || "personal";
  if (body.managed !== undefined && typeof body.managed !== "boolean") return badRequest("managed is true or false");
  if (!name) return badRequest("name required");
  if (name.length > 80) return badRequest("name too long");
  return { name, ask: text(body.ask), clientId, managed: body.managed !== false };
}

/** The team that runs an unmanaged product (AFK-14294), where the body names one of its client's; absent, the store makes one of its name, and refuses one on a product afk runs. */
function teamIdOf(body: Record<string, unknown>): { teamId?: string } {
  const teamId = text(body.teamId);
  return teamId ? { teamId } : {};
}

/** Who may make it: its client's Admin (AFK-1039), with no connections from a driver (AFK-12989), under a name no product has. */
async function makerRefusal(req: Request, name: string, clientId: string, connections: unknown): Promise<Response | null> {
  if (!await getClient(clientId)) return badRequest("no such client");
  const refused = refusal(req, "admin", { kind: "client", id: clientId }) ?? driverConnectionsRefusal(req, connections);
  if (refused) return refused;
  if ((await listProducts()).some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    return NextResponse.json({ error: `a product named "${name}" already exists` }, { status: 409 });
  }
  return null;
}

/** An unmanaged product's uses as the body lists them: its code, and one connection of each kind. */
function readUses(connections: unknown, managed: boolean): Response | Use[] {
  if (connections === undefined) return [];
  if (managed) return badRequest("a product afk runs has no connections");
  if (!Array.isArray(connections)) return badRequest("connections must be a list");
  const uses = connections.map(readUseInput);
  if (!uses.some((u) => u.use.kind === "code")) return badRequest("Pick the product's code: afk reads an unmanaged product from its code host.");
  return new Set(uses.map((u) => u.use.kind)).size < uses.length ? badRequest("A product uses one connection of each kind.") : uses;
}

/** Each use checked before anything is made, so a refused row makes nothing. */
async function usesRefusal(clientId: string, uses: Use[], fixtures: boolean): Promise<Response | null> {
  try {
    for (const u of uses) await checkClientUse(clientId, u.connectionId, u.use, fixtures);
    return null;
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: e instanceof ConnectionRefused ? 409 : 500 });
  }
}

function reposRefusal(repos: unknown): Response | null {
  return repos !== undefined && !isRepoList(repos) ? badRequest("repos must be a list of { name, url? }") : null;
}

/** Each use written to the new product, checked again as it is written (AFK-9810); what stopped one, where one did. */
async function useEach(req: Request, product: Product, uses: Use[], fixtures: boolean): Promise<string | undefined> {
  for (const u of uses) {
    try {
      const made = await useConnection(product, u.connectionId, u.use, undefined, fixtures);
      await noteSettingWrite(req, `product:${product.id}`, "product.connection.use", { use: made.id, connection: made.connectionId, kind: made.kind, place: made.place });
    } catch (e) {
      return `${product.name} was added, but a connection wasn't used: ${(e as Error).message}. Use it from Settings.`;
    }
  }
  return undefined;
}

const text = (value: unknown) => String(value ?? "").trim();

const badRequest = (error: string) => NextResponse.json({ error }, { status: 400 });

function isRepoList(value: unknown): value is StartingRepo[] {
  return (
    Array.isArray(value) &&
    value.every(
      (r) =>
        typeof r === "object" &&
        r !== null &&
        typeof r.name === "string" &&
        r.name.trim() !== "" &&
        (r.url === undefined || r.url === null || typeof r.url === "string"),
    )
  );
}
