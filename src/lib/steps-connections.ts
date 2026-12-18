/**
 * A proof's steps on a fixture product's connections (AFK-13709, on the
 * Security lead's AFK-13725 and the ops manager's AFK-13727; the Security
 * standard's *Staging, promotion and rollback*): on staging's fixture board
 * they bind an unmanaged product to a connection its client already holds,
 * at a place inside that connection's reach, and change or stop only a use
 * the steps added. A landing or import use stays a person's, as does every
 * client-level connection route and callback. Steps carrying their
 * session's ref press these routes as Proof session (`PROOF_SESSION_NAMED`),
 * whose sight is Admin at fixture clients alone, so the proxy hands on that
 * ref from the hub's lease; steps without one are refused, as is any board
 * whose store holds no fixture seed's stamp.
 *
 * On a managed fixture product the steps set and stop a `publish` use alone
 * (AFK-14488, on the Security lead's AFK-14474), through a Confluence
 * connection the same client holds on the fixture Atlassian site, which the
 * chart's `seed.fixtureAtlassianSite` names as {@link FIXTURE_SITE_ENV}.
 * Where it names none, every such use is refused.
 */
import { NextResponse } from "next/server";
import type { Product } from "./domain/products";
import { KIND_OF_PURPOSE, type UseRow } from "./store/connections";
import { getUse, listUseIdsAddedBy } from "./store/bound/connections";
import { connectionViews, readLandInput, readPublishInput, readUseInput, stopUseAsSteps, useConnectionAsSteps, useForPublishing } from "./connections/connect";
import { ConnectionRefused } from "./connections/types";
import { OpenBaoError } from "./openbao";
import { pressedByFrom } from "./proof-session";
import { personFrom, STEPS_DRIVER } from "./sign-in";
import { getSetting } from "./store/bound/settings";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { noteSettingWrite } from "./people";

/** What a use the steps add is marked as added by, before the session's ref. */
export const STEPS_USE_BY = "a proof's steps";

/** What the chart's `seed.fixtureAtlassianSite` renders as: the one Atlassian site a proof's steps publish through (AFK-14488). */
export const FIXTURE_SITE_ENV = "AFK_FIXTURE_ATLASSIAN_SITE";

/** The fixture Atlassian site this board's chart names, lower-cased; null where it names none, or on a real board. */
export function fixtureAtlassianSite(env: Record<string, string | undefined> = process.env): string | null {
  const real = env.AFK_REAL_BOARD?.trim().toLowerCase();
  if (real === "1" || real === "true") return null;
  return env[FIXTURE_SITE_ENV]?.trim().toLowerCase() || null;
}

/** The kinds of use the steps bind: reading and tracking, never a delivery's. */
const STEPS_KINDS: readonly string[] = ["code", "tracker", "wiki"];

/** The steps' answer to a new use, or null where the caller is no proof's steps and the route answers as before. */
export async function stepsUse(req: Request, product: Product, body: Record<string, unknown>): Promise<NextResponse | null> {
  const publishing = readPublishInput(body);
  const ref = await stepsRef(req, product, publishing ? "publish" : undefined);
  if (typeof ref !== "string") return ref;
  if (publishing) return stepsPublish(req, product, publishing.connectionId, ref);
  const { connectionId, use } = readUseInput(body);
  if (readLandInput(body) || !STEPS_KINDS.includes(use.kind)) return refuse("a proof's steps bind a product's code, tracker or wiki alone, never a landing, import or delivery use");
  const made = await refused(() => useConnectionAsSteps(product, connectionId, use, mark(ref)));
  if (made instanceof NextResponse) return made;
  await noteSettingWrite(req, `product:${product.id}`, "product.connection.use", { use: made.id, connection: made.connectionId, kind: made.kind, place: made.place });
  return NextResponse.json({ connection: made, connections: await connectionViews(product.id) }, { status: 201 });
}

/** The steps' `publish` use on a managed fixture product (AFK-14488): through a connection on the fixture Atlassian site, in place only of one they added. */
async function stepsPublish(req: Request, product: Product, connectionId: string, ref: string): Promise<NextResponse> {
  const site = fixtureAtlassianSite();
  if (!site) return refuse("a proof's steps set a publish use only where this board names its fixture Atlassian site, and it names none");
  const made = await refused(() => useForPublishing(product, connectionId, { ...mark(ref), site }));
  if (made instanceof NextResponse) return made;
  const { view, replaced } = made;
  await noteSettingWrite(req, `product:${product.id}`, "product.connection.use", {
    use: view.id,
    connection: view.connectionId,
    purpose: "publish",
    before: replaced ? { use: replaced.id, connection: replaced.connectionId, place: replaced.scope } : null,
    after: { use: view.id, connection: view.connectionId, place: view.place },
  });
  return NextResponse.json({ connection: view, connections: await connectionViews(product.id) }, { status: 201 });
}

/** The steps' answer to a Change of a use they added, or null for anyone else. */
export async function stepsChange(req: Request, product: Product, useId: string, body: Record<string, unknown>): Promise<NextResponse | null> {
  const ref = await stepsRef(req, product);
  if (typeof ref !== "string") return ref;
  const before = await getUse(useId);
  const kind = before && before.productId === product.id ? KIND_OF_PURPOSE[before.purpose] : undefined;
  if (!before || !kind) return refuse("No such use on this product.", 404);
  const use = { kind, ...placeAfter(before, body) };
  const changed = await refused(() => useConnectionAsSteps(product, before.connectionId, use, { ...mark(ref), replacing: before.id }));
  if (changed instanceof NextResponse) return changed;
  await noteSettingWrite(req, `product:${product.id}`, "product.connection.use", { use: changed.id, connection: changed.connectionId, kind, before: { place: before.scope, public: before.public }, after: { place: changed.place, public: changed.public } });
  return NextResponse.json({ connection: changed, connections: await connectionViews(product.id) });
}

/** The place and public mark a Change leaves a use with: the body's, else the use's own. */
function placeAfter(before: UseRow, body: Record<string, unknown>): { place: string; public: boolean } {
  return { place: typeof body.place === "string" ? body.place : before.scope, public: typeof body.public === "boolean" ? body.public : before.public };
}

/** The steps' answer to stopping a use, which goes only where the steps added it, or null for anyone else. */
export async function stepsStop(req: Request, product: Product, useId: string): Promise<NextResponse | null> {
  const use = await getUse(useId);
  const ref = await stepsRef(req, product, use?.productId === product.id ? use.purpose : undefined);
  if (typeof ref !== "string") return ref;
  const gone = await stopUseAsSteps(product, useId, STEPS_USE_BY);
  if (!gone) return refuse("no use of the steps' by that id on this product: a person's use is a person's to stop, never a proof's steps'");
  await noteSettingWrite(req, `product:${product.id}`, "product.connection.stop", { use: gone.id, connection: gone.connectionId, before: { purpose: gone.purpose, place: gone.scope } });
  return NextResponse.json({ connections: await connectionViews(product.id) });
}

/**
 * The connections GET's answer as the steps carrying `ref` are sent it
 * (AFK-13874, the Security standard's amendment AFK-13882): each use their
 * ref added carries `addedBy`, matched whole, and every other use goes as
 * anyone reads it. Kept off the view itself, which the memo, the writes'
 * answers and Overview share, so nobody else is ever sent it.
 */
export async function withStepsAddedBy(read: Response, productId: string, ref: string): Promise<Response> {
  if (!read.ok) return read;
  const by = mark(ref).by;
  const own = new Set(await listUseIdsAddedBy(productId, by));
  const body = (await read.json()) as { connections: { id: string }[] };
  return NextResponse.json({ ...body, connections: body.connections.map((c) => (own.has(c.id) ? { ...c, addedBy: by } : c)) });
}

/**
 * The ref of the session whose steps press, where they may bind here; a
 * refusal for steps that may not; null for anyone else. A managed product
 * is theirs only for a `publish` use (AFK-14488).
 */
async function stepsRef(req: Request, product: Product, purpose?: string): Promise<string | NextResponse | null> {
  const ref = pressedByFrom(req);
  if (!ref) return personFrom(req)?.startsWith(STEPS_DRIVER) ? refuse("a proof's steps bind a connection only with their session's ref, which this token doesn't carry") : null;
  if (!await getSetting(SEED_STAMP_KEY)) return refuse("a proof's steps bind a connection only on a fixture board, and this board's store holds no fixture seed's stamp");
  if (product.managed !== false && purpose !== "publish") return refuse(`${product.name} is a product afk runs, whose connections a proof's steps bind only to publish its artefacts`);
  return ref;
}

const mark = (ref: string) => ({ by: `${STEPS_USE_BY} · ${ref}`, own: STEPS_USE_BY });

/** The write's view, or its refusal answered as the routes answer one. */
async function refused<T>(write: () => Promise<T>): Promise<T | NextResponse> {
  try {
    return await write();
  } catch (err) {
    if (err instanceof ConnectionRefused) return refuse(err.message, 409);
    return refuse((err as Error).message, err instanceof OpenBaoError ? 503 : 500);
  }
}

const refuse = (error: string, status = 403) => NextResponse.json({ error }, { status });
