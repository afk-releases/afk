import { createHash } from "node:crypto";
import { kindOf, platformNamed, platformsHere, standInOriginHere, type ClickOpPlatform } from "./click-op-platforms";
import { boardOrigin, driverPlan, type PlanWorld } from "./click-op-plan";
import type { DeclaredPlatform, PaneReach, PlatformSpec } from "./domain/click-op-platforms";
import { declaredPlatformsOn } from "./click-ops-switch";
import type { Todo } from "./domain/todos";
import type { ClickOp } from "./domain/click-ops";
import { isClickOp } from "./click-op";
import { declaredPlatformsFor } from "./store/bound/click-op-platforms";
import { getProduct } from "./store/bound/products";

/**
 * The platforms a product's click ops may name (AFK-11816, part 1 of
 * AFK-11782's plan): afk's built-ins, then those its client declares, then
 * its own, and on a copy its stand-in, read by the product of the click op
 * wherever its driver's plan is worked out; and the hash an Approve binds,
 * which covers the platform, declared or built-in, as the driver reaches it
 * (decision 11, AFK-12280).
 *
 * Read on the server alone.
 */

/** Where a platform declared on the copy's own host finds its stand-in pages: where the built-in stand-in does (`standInOriginHere`). */
export function declaredStandInOrigin(origin: string | null, env: Record<string, string | undefined> = process.env): string | null {
  return standInOriginHere(origin, env);
}

/** The declarations that reach a product, as the driver reaches each: its client's, then its own. */
export async function declaredPlatforms(productId: string, origin: string | null, env: Record<string, string | undefined> = process.env): Promise<ClickOpPlatform[]> {
  const standIn = declaredStandInOrigin(origin, env);
  return (await declaredPlatformsFor(productId)).map((d) => declaredPlatform(d, standIn));
}

/** The world a click op of this product's driver is planned in: this afk's origin and env, the declarations that reach the product, and the switch. */
export async function planWorldFor(productId: string, env: Record<string, string | undefined> = process.env): Promise<PlanWorld> {
  const origin = boardOrigin(env);
  const [declared, declaredOn, product] = await Promise.all([declaredPlatforms(productId, origin, env), declaredPlatformsOn(), getProduct(productId)]);
  return { origin, env, declared, declaredOn, product: product?.name ?? null };
}

/** The platform a click op names, among those that reach its product; null where none is called that. */
export function platformOf(clickOp: Pick<ClickOp, "platform">, world: PlanWorld): ClickOpPlatform | null {
  return platformNamed(clickOp.platform, platformsHere(world.origin, world.env, world.declared ?? []));
}

/**
 * Whether an Approve binds a click op's platform: one in afk's browser, whose
 * driver reaches the platform's hosts and pages. A device-code run's reach,
 * and a Settings click op's, is the click op's own, so its hash alone binds it.
 */
function bindsPlatform(clickOp: Pick<ClickOp, "signIn" | "settings">): boolean {
  return clickOp.signIn.kind === "screen" && !clickOp.settings;
}

/**
 * The hash an Approve binds (decision 11; AFK-12280): a click op in afk's
 * browser mixes in its platform's digest, a declaration's or a built-in's, so
 * a platform changed since the pane drew refuses the Approve with the words a
 * changed click op meets. Any other click op keeps the hash of its own column.
 */
export function boundHash(clickOp: Pick<ClickOp, "hash" | "signIn" | "settings">, platform: ClickOpPlatform | null): string {
  if (!platform || !bindsPlatform(clickOp)) return clickOp.hash;
  return createHash("sha256").update(`${clickOp.hash}:${digestOf(platform)}`).digest("hex").slice(0, 16);
}

/** Why a driver may not start on an approved click op whose platform changed since Approve, or null. */
export function approvalMoved(clickOp: Pick<ClickOp, "approved">, platform: ClickOpPlatform): string | null {
  if (clickOp.approved?.platform === digestOf(platform)) return null;
  return `${platform.name} changed since this click op was approved, so afk starts no browser on it: what was approved is not where the driver would go now`;
}

/** A platform's digest as the driver reaches it: a declaration's as `platformDigest` reads it, a built-in's as `builtInDigest` does. */
export function digestOf(platform: ClickOpPlatform): string {
  return platform.declared ? platform.declared.digest : builtInDigest(platform);
}

/** What an approval keeps of a click op's platform: its digest as the pane drew it, for a click op an Approve binds it on. */
export function approvedPlatform(clickOp: Pick<ClickOp, "signIn" | "settings">, platform: ClickOpPlatform | null): { platform?: string } {
  return platform && bindsPlatform(clickOp) ? { platform: digestOf(platform) } : {};
}

/**
 * The digest of one of afk's built-in platforms, a copy's stand-in among
 * them, as the driver reaches it (AFK-12280): its name, hosts, the shapes of
 * the hosts a click op names, sign-in, account reading and sign-out.
 */
export function builtInDigest(platform: ClickOpPlatform): string {
  const hosts = platform.hosts.map((h) => h.toLowerCase()).sort();
  const ownHosts = [...(platform.ownHosts ?? [])].sort();
  const signOut = platform.signOut ? { url: platform.signOut.url, press: platform.signOut.press ?? null } : null;
  const body = JSON.stringify([platform.name.trim(), platform.signIn, platform.account, signOut, hosts, ownHosts]);
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

/** Where a browser click op's driver would go, as its pane draws it (rows P1 to P3), with the hash its Approve sends. */
export async function paneReach(todo: { productId: string; clickOp: ClickOp }): Promise<PaneReach> {
  const world = await planWorldFor(todo.productId);
  const platform = platformOf(todo.clickOp, world);
  const hash = boundHash(todo.clickOp, platform);
  const declared = platform?.declared ? { scope: platform.declared.scope, name: platform.declared.name, approverId: platform.declared.approverId, approvedBy: platform.declared.approvedBy, approvedAt: platform.declared.approvedAt } : null;
  const plan = driverPlan(todo.clickOp, null, world);
  if ("refused" in plan) return { hosts: [], declared, refused: plan.refused, hash };
  return { hosts: plan.hosts.map((h) => kindOf(plan.platform, h)), declared, refused: null, hash };
}

/** The digest of a declared platform as the driver reaches it: its name, pages, account reading, sign-out, hosts with their kinds and rules, and the shapes of its keys. */
export function platformDigest(name: string, spec: PlatformSpec): string {
  const hosts = [...spec.hosts]
    .map((d) => ({ host: d.host.toLowerCase(), kind: d.kind, ...(d.inspect ? { inspect: { methods: [...d.inspect.methods].sort(), paths: [...d.inspect.paths].sort() } } : {}) }))
    .sort((a, b) => a.host.localeCompare(b.host));
  // A declaration's key shapes (AFK-11820) are in it only where it names some, so one without keeps the digest it had.
  const shapes = spec.keyShapes?.length ? [spec.keyShapes.map((k) => [k.prefix, k.chars, k.min, k.max])] : [];
  const body = JSON.stringify([name.trim(), spec.signIn, spec.account, { url: spec.signOut.url, press: spec.signOut.press ?? null }, hosts, ...shapes]);
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

/**
 * A declaration as the driver reaches it: its hosts, every one of them each
 * click op on it reaches, with their kinds, and on a copy that serves the
 * stand-ins, a platform on the copy's own host served as its stand-in is.
 */
export function declaredPlatform(d: DeclaredPlatform, standInOrigin: string | null): ClickOpPlatform {
  const hosts = d.hosts.map((h) => h.host.toLowerCase());
  const origin = standInOrigin ? standInOrigin.replace(/\/+$/, "") : null;
  const onCopy = origin !== null && hosts.includes(new URL(origin).hostname.toLowerCase());
  return {
    name: d.name,
    hosts,
    signIn: d.signIn,
    account: d.account,
    signOut: d.signOut,
    kinds: d.hosts.map((h) => ({ ...h, host: h.host.toLowerCase() })),
    ...(d.keyShapes?.length ? { keyShapes: d.keyShapes } : {}),
    declared: { ...d.at, approverId: d.approvedBy.id, approvedBy: d.approvedBy.name, approvedAt: d.approvedAt, digest: platformDigest(d.name, d) },
    ...(onCopy ? { standIn: { origin: origin! } } : {}),
  };
}

/** The digest of a change to a declaration: a verdict binds to exactly this change. */
export function platformChangeDigest(c: { action: string; name: string; at: { scope: string; id: string }; spec: PlatformSpec; why: string }): string {
  return createHash("sha256").update(JSON.stringify([c.action, c.at.scope, c.at.id, c.name.trim().toLowerCase(), platformDigest(c.name, c.spec), c.why])).digest("hex");
}

/** Where a click op's driver would go, for its pane: a click op in afk's browser alone, null for any other todo. */
export async function paneReachOf(todo: Todo): Promise<PaneReach | null> {
  if (!isClickOp(todo)) return null;
  if (todo.clickOp.settings || todo.clickOp.signIn.kind !== "screen") return null;
  return await paneReach(todo as Todo & { clickOp: ClickOp });
}
