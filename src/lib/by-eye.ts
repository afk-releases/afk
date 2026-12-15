import { recordDecision } from "./approvals";
import { askByEyeSetUp, byEyeBefore, getByEyeCheck, settleByEyeCheck } from "./store/bound/by-eye";
import { UX_MANAGER_OFF } from "./by-eye-words";
import { getDeliveryTarget, lastDelivered } from "./store/bound/deliveries";
import { lastLandedAtOf } from "./store/bound/landings";
import { getProduct } from "./store/bound/products";
import { declaredEnvironment } from "./environments/declared";
import type { ByEyeCheck, ByEyeItem } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import type { Product } from "./domain/products";
import type { PlatformText } from "./platform-text";
import { tellRole } from "./role-words";
import { toldHow } from "./told-how";
import { byEyeAcceptedTask, byEyeRedirectedTask, byEyeSetUpTask } from "./wakes";

/**
 * By-eye checks in the Inbox (AFK-1953, P4 of AFK-1909's plan), called
 * *Device check* on every screen since AFK-11897; the tools, the store's
 * `by_eye` kind and `.afk/environment.yaml`'s `by_eye` key keep the old
 * name, since sessions and products already use them. A check is
 * one thing on the UX manager's list of what is not yet verified by eye,
 * put to the Inbox once its change has reached the place checks look at: the
 * delivery target its `.afk/environment.yaml` names in `by_eye`, or, for a
 * product that declares no environment, its newest landing. A product that
 * declares one and names no `by_eye` has nowhere a person can look, since no
 * product keeps an integration (AFK-10070): no check is put there, and the
 * by-eye sweep passes it by.
 *
 * Three presses settle or serve one, each a person's alone (the route
 * refuses a session): *Set it up*, Accept and Redirect. Each reaches the UX
 * manager through `tellRole`, told where it is live and woken otherwise,
 * kept until it hears.
 */

export const BY_EYE_LABEL = "Device check";

/**
 * Where a product's by-eye checks look: its `by_eye` target; for a product
 * declaring no environment, `integration`, the name its newest landing has
 * always been read under; and null for one that declares an environment and
 * names no `by_eye`, which has nowhere to look (AFK-10070).
 */
export async function byEyeEnvironment(product: Pick<Product, "repos">): Promise<string | null> {
  const d = await declaredEnvironment(product);
  if (d?.spec?.byEye) return d.spec.byEye;
  return d?.spec?.kind === "cluster" ? null : "integration";
}

/** Why a product's by-eye checks can't be put: it declares an environment and names no `by_eye` (AFK-10070). */
export function nowhereToLook(product: Pick<Product, "name">): string {
  return `${product.name} keeps no integration, and its .afk/environment.yaml names no by_eye target, so a by-eye check has nowhere a person can look: name the delivery target its devices reach in by_eye`;
}

/**
 * When each product's by-eye environment last received something, where
 * afk knows: a named target's newest delivery, read from afk's delivery
 * record; or, for a product declaring no environment, its newest landing.
 * One statement for every landing read. A product with nowhere to look is
 * left out.
 */
export async function byEyeReachedAt(products: Product[]): Promise<Map<string, { environment: string; at: string | null }>> {
  const out = new Map<string, { environment: string; at: string | null }>();
  const byLanding: string[] = [];
  for (const p of products) {
    const environment = await byEyeEnvironment(p);
    if (environment === null) continue;
    if (environment !== "integration") {
      out.set(p.id, { environment, at: (await lastDelivered(p.id, environment))?.finishedAt ?? null });
      continue;
    }
    byLanding.push(p.id);
  }
  const landed = await lastLandedAtOf(byLanding);
  for (const id of byLanding) out.set(id, { environment: "integration", at: landed.get(id) ?? null });
  return out;
}

/** A check as its pane reads it: with when its environment last received something, and what earlier answers on its item found. */
export async function byEyeItemOf(check: ByEyeCheck): Promise<ByEyeItem> {
  const product = await getProduct(check.productId);
  const reached = product ? (await byEyeReachedAt([product])).get(product.id) : undefined;
  // Only where it still looks where it did: a product that moved its by_eye since says nothing of this one.
  const reachedAt = reached && reached.environment === check.environment ? reached.at : null;
  const before = (await byEyeBefore(check)).map(({ id, outcome, note, settledAt, surfaceRef }) => ({ id, outcome, note, settledAt, surfaceRef }));
  const target = check.environment === "integration" ? null : await getDeliveryTarget(check.productId, check.environment);
  return { check, reachedAt, before, environmentUrl: target?.spec.place?.url ?? null };
}

/** What a press needs of the world beyond the store — the suite scripts it. */
export interface ByEyeWorld {
  tell: (productId: string, key: string, task: PlatformText, type: "by_eye_set_up" | "by_eye_accepted" | "by_eye_redirected", check: ByEyeCheck) => Promise<"message" | "wake" | null>;
}

const managerWorld: ByEyeWorld = {
  tell: async (productId, key, task, type, check) =>
    toldHow(
      await tellRole(
        { productId, job: "ux_manager" },
        key,
        { message: task, event: { type, payload: { check: check.id, item: check.item } } },
        { wakeLabel: BY_EYE_LABEL },
      ),
    ),
};

export type ByEyePress = { ok: true; check: ByEyeCheck; told: "message" | "wake" | null } | { ok: false; status: 400 | 404 | 409; error: string };

async function waiting(id: string): Promise<ByEyeCheck | ByEyePress> {
  const check = await getByEyeCheck(id);
  if (!check) return { ok: false, status: 404, error: "no such by-eye check" };
  if (check.outcome) return { ok: false, status: 409, error: `this check was already ${check.outcome}` };
  return check;
}

/** A press as Audit keeps it (AFK-11897): a person's answer on the product, on the todo for the surface. */
async function recordPress(check: ByEyeCheck, by: Actor | null, what: string): Promise<void> {
  await recordDecision({ person: by, kind: "answer", what, scope: { kind: "product", id: check.productId }, ...(check.surfaceRef ? { on: check.surfaceRef } : {}) });
}

/**
 * *Set it up*: stamped as asked, and the UX manager told to set the state
 * up. Refused, with nothing stamped, where the check's steps set it up, or
 * where the UX manager is off and nobody would (AFK-11897).
 */
export async function pressSetUp(id: string, by: Actor | null = null, world: ByEyeWorld = managerWorld): Promise<ByEyePress> {
  const found = await waiting(id);
  if ("ok" in found) return found;
  if (found.setUp === "steps") return { ok: false, status: 409, error: "this check's own steps set it up: follow them" };
  const product = await getProduct(found.productId);
  if (!product?.rolesOn.includes("ux_manager")) return { ok: false, status: 409, error: UX_MANAGER_OFF };
  const check = await askByEyeSetUp(id);
  if (!check) return { ok: false, status: 409, error: "this check was settled as you pressed" };
  await recordPress(check, by, `asked for device check ${JSON.stringify(check.title)} to be set up`);
  const told = await world.tell(check.productId, `by_eye_set_up:${check.id}`, byEyeSetUpTask(check), "by_eye_set_up", check);
  return { ok: true, check, told };
}

/** Accept: checked on a device, and the UX manager told to take it off its list. */
export async function pressAccept(id: string, by: Actor | null, world: ByEyeWorld = managerWorld): Promise<ByEyePress> {
  const found = await waiting(id);
  if ("ok" in found) return found;
  const check = await settleByEyeCheck(id, "accepted", null, by);
  if (!check) return { ok: false, status: 409, error: "this check was settled as you pressed" };
  await recordPress(check, by, `accepted device check ${JSON.stringify(check.title)}`);
  const told = await world.tell(check.productId, `by_eye_accepted:${check.id}`, byEyeAcceptedTask(check), "by_eye_accepted", check);
  return { ok: true, check, told };
}

/** Redirect: what the person found, which the UX manager files or adds to the todo owning the surface. */
export async function pressRedirect(id: string, words: string, by: Actor | null, world: ByEyeWorld = managerWorld): Promise<ByEyePress> {
  const said = words.trim();
  if (!said) return { ok: false, status: 400, error: "say what you found: the UX manager files it" };
  const found = await waiting(id);
  if ("ok" in found) return found;
  const check = await settleByEyeCheck(id, "redirected", said, by);
  if (!check) return { ok: false, status: 409, error: "this check was settled as you pressed" };
  await recordPress(check, by, `redirected device check ${JSON.stringify(check.title)}: ${said}`);
  const told = await world.tell(check.productId, `by_eye_redirected:${check.id}`, byEyeRedirectedTask(check, said), "by_eye_redirected", check);
  return { ok: true, check, told };
}
