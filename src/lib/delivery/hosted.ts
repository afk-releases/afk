import { deliveryOverridesFor } from "../store/bound/chains";
import { getDeliveryTarget, lastDelivered, listDeliveries } from "../store/bound/deliveries";
import { listProductsForClient } from "../store/bound/products";
import type { Delivery, EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget, DeliveryTargetSpec, HostedTarget } from "../domain/releases";
import { nextWindowOpening, promotionWindowOpen } from "./window";
import { readOpsPolicy, type OpsWorld } from "../ops-wakes";
import { chainOf, ranOn } from "./chain";
import { span } from "./span";
import { isAncestor } from "./verdicts";
import { utcWords } from "../moment-words";

/**
 * A shared cluster's gate (AFK-1141, T10 of AFK-988's plan): a platform
 * product's delivery to dev changes a hosted product's stg, and its delivery to live
 * every hosted prd. A cluster target names the other products' targets it
 * hosts (`hosts` on its declaration, on the user's card), and its delivery
 * reads each one's chain as that chain's own gates would: one evidence line
 * per hosted target, unmet while
 *
 * - its **promotion is open**: a delivery to it is running, or was evaluated
 *   in the last hour and still waits on its confirming call; or
 * - a **window** or **watch** gate its own chain step names is shut, read
 *   against the hosted product's accepted Ops policy (a missing number
 *   fails closed, as there). A hosted target in no chain binds only the
 *   open-promotion check: no chain means no change.
 *
 * A Production approver of the hosting product may override a line, with a
 * reason, as any gate but a skipped step; a rollback of the cluster target
 * passes them all, since rollback comes first (decision 18). Hosted products
 * are the hosting product's client's own: reading another client's chains
 * would need a grant.
 */

/** How long an evaluated hosted delivery reads as a promotion in flight: one evaluated and left unconfirmed longer is abandoned. */
export const IN_FLIGHT_MS = 60 * 60_000;

/**
 * A hosted product's promotion still open on `target` at `at` (AFK-8983):
 * the newer of its newest running delivery and its newest evaluation under
 * `IN_FLIGHT_MS` old, each asked for alone, however many deliveries the
 * target has had since. None where neither stands.
 */
export async function openPromotion(productId: string, target: string, at: Date): Promise<Delivery | undefined> {
  const [running] = await listDeliveries(productId, { target, state: "running", limit: 1 });
  const [fresh] = await listDeliveries(productId, { target, state: "evaluated", since: new Date(at.getTime() - IN_FLIGHT_MS + 1).toISOString(), limit: 1 });
  return running && fresh ? (fresh.createdAt > running.createdAt ? fresh : running) : (running ?? fresh);
}

export function hostsOf(spec: DeliveryTargetSpec): HostedTarget[] {
  return spec.kind === "app-store" || spec.kind === "publish" || spec.kind === "vercel" ? [] : (spec.hosts ?? []);
}

export const hostedKey = (h: HostedTarget) => `hosted:${h.product}/${h.target}`;

async function hostedProduct(product: Product, name: string): Promise<Product | null> {
  const mine = await listProductsForClient(product.clientId);
  return mine.find((p) => p.id !== product.id && (p.name === name || p.slug === name)) ?? null;
}

/** Why a declaration's `hosts` can't stand, or null where each names a target of another product of this client. */
export async function hostsProblem(product: Product, spec: DeliveryTargetSpec): Promise<string | null> {
  const hosts = hostsOf(spec);
  const seen = new Set<string>();
  for (const h of hosts) {
    const p = await hostedProduct(product, h.product);
    if (!p) return `hosts: ${product.name}'s client has no other product ${h.product}; a cluster hosts only targets on products of its own client`;
    if (seen.has(`${p.id}/${h.target}`)) return `hosts: ${h.product}'s ${h.target} is named twice`;
    seen.add(`${p.id}/${h.target}`);
    if (!(await getDeliveryTarget(p.id, h.target))) return `hosts: ${p.name} has no delivery target ${h.target}`;
  }
  return null;
}

/**
 * The hosted targets' lines for a delivery of `version` to `target`, or none
 * where it hosts nothing or the delivery is a rollback. Pure apart from what
 * it reads, like the chain judge.
 */
export async function judgeHosted(input: {
  product: Product;
  target: DeliveryTarget;
  version: string;
  prior: Delivery | null;
  git: string;
  world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">;
  at?: Date;
}): Promise<EvidenceItem[]> {
  const { product, target, version, prior, git, world } = input;
  const hosts = hostsOf(target.spec);
  if (hosts.length === 0) return [];
  const at = input.at ?? new Date();

  // A rollback, or what it runs already, isn't held behind another product's promotion.
  if (prior) {
    const ran = await ranOn(product.id, target.name, version);
    if (ran.length && (prior.version === version || (await isAncestor(git, version, prior.version)))) return [];
  }

  const evidence: EvidenceItem[] = [];
  for (const h of hosts) {
    const key = hostedKey(h);
    const line = (label: string, met: boolean, detail?: string[]): EvidenceItem => ({ key, label, met, overridable: true, ...(detail?.length ? { detail } : {}) });
    const p = await hostedProduct(product, h.product);
    if (!p || !(await getDeliveryTarget(p.id, h.target))) {
      evidence.push(line(`hosts ${h.product}'s ${h.target}, which ${p ? `${p.name} no longer declares` : `isn't a product of ${product.name}'s client`}: its chain can't be read`, false));
      continue;
    }
    const where = `${p.name}'s ${h.target}`;
    const shut: string[] = [];
    const detail: string[] = [];

    const open = await openPromotion(p.id, h.target, at);
    if (open) shut.push(`its promotion of ${open.version.slice(0, 7)} is open (${open.state === "running" ? "running" : `evaluated ${span(at.getTime() - new Date(open.createdAt).getTime())} ago, awaiting its confirming call`})`);

    const place = await chainOf(p.id, h.target);
    const gates = place ? place.chain.spec.steps[place.index].gates.map((g) => g.gate) : [];
    if (gates.includes("window") || gates.includes("watch")) {
      const policy = await readOpsPolicy(p.id, world);
      const schedule = policy.status === "accepted" ? policy.schedule : null;
      if (gates.includes("window")) {
        if (!schedule?.windows.length) shut.push(`${p.name}'s accepted Ops policy names no window: to judge its window by`);
        else if (!promotionWindowOpen(schedule, at)) {
          const next = nextWindowOpening(schedule, at);
          shut.push(`outside ${p.name}'s promotion windows${next ? `: the next opens ${utcWords(next)}` : ""}`);
          detail.push(...schedule.windows.map((w) => w.text));
        }
      }
      if (gates.includes("watch")) {
        const last = await lastDelivered(p.id, h.target);
        if (!schedule?.watchMs) shut.push(`${p.name}'s accepted Ops policy names no watch:`);
        else if (last?.finishedAt) {
          const since = at.getTime() - new Date(last.finishedAt).getTime();
          if (since < schedule.watchMs) shut.push(`in the watch after ${last.version.slice(0, 7)}: ${span(schedule.watchMs - since)} to go`);
        }
      }
    }
    const named = [place ? `${place.chain.name}'s step` : "in no chain", ...gates.filter((g) => g === "window" || g === "watch")].join(", ");
    evidence.push(shut.length ? line(`hosts ${where}: ${shut.join("; ")}`, false, detail) : line(`hosts ${where}: no promotion open, and its gates are clear (${named})`, true));
  }

  const overrides = await deliveryOverridesFor(product.id, target.name, version);
  for (const e of evidence) {
    if (e.met) continue;
    const o = overrides.filter((x) => x.gate === e.key).at(-1);
    if (!o) continue;
    e.met = true;
    e.override = { by: o.by?.name ?? "someone", reason: o.reason, at: o.createdAt };
  }
  return evidence;
}
