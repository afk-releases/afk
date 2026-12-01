import { latestDocVersion } from "./store/bound/doc-versions";
import { getOpsReferenceRead, listOpsReferences, stampOpsReferenceRead, unstampOpsReferenceRead } from "./store/bound/ops-reference";
import { listProducts } from "./store/bound/products";
import type { Product } from "./domain/products";
import type { RoleWakeResult } from "./domain/sessions";
import type { OpsReferenceRead } from "./store/ops-reference";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { withStamp, type ToldStamp } from "./told-stamp";
import { OPS_REFERENCE_WAKE_TASK } from "./wakes";

/**
 * The Security lead's read of the Ops reference (AFK-6984, todo B of
 * AFK-6950's plan). The ops manager keeps its Ops reference without a card,
 * so no person reads each change to it: the Security lead does, against the
 * accepted Ops policy, and raises a finding on any line that allows what the
 * policy doesn't.
 *
 * Every ten minutes, for each product with the Security lead on and an Ops
 * reference (the ops manager's own document under `OPS_REFERENCE_TITLE`),
 * the sweep wakes the lead where the reference has a version past the last
 * one a wake carried, and no such wake went within a day. The wake carries
 * every version since: its task is fixed (`OPS_REFERENCE_WAKE_TASK`), and
 * `read_reference_changes` hands the lead those versions, each diffed
 * against the one before. A product with no Ops reference wakes nothing.
 *
 * The read is stamped before the wake (`ops_reference_reads`), so the tool
 * reads it once the session comes up, and put back where the wake is
 * refused or its session never comes up. The wake's `ops_reference_wake`
 * event carries the stamp (`told-stamp.ts`), so a restart, or a session
 * that ends before it hears the words, puts it back too (`lost-tells.ts`),
 * and the next tick wakes the lead for the same versions.
 */
export const OPS_REFERENCE_SWEEP_MS = 10 * 60 * 1000;
export const OPS_REFERENCE_DAY_MS = 24 * 3_600_000;
/** How far short of its day a tick still counts as due: a tick's own drift, well inside one sweep. */
export const OPS_REFERENCE_SLACK_MS = 60_000;

/** What the wake is titled. */
export const OPS_REFERENCE_LABEL = "Ops reference";

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface OpsReferenceWorld {
  wake: (productId: string, event: { type: "ops_reference_wake"; payload: unknown }) => Promise<RoleWakeResult>;
  /** Run `undo` should the session a wake started never come up (`RoleWakes.ifWokenStartFails`). */
  ifStartFails: (sessionId: string, undo: () => Promise<void>) => void;
}

const managerWorld: OpsReferenceWorld = {
  // `replaceIfLive`, as the transcript review's wake: a lead left waiting on
  // the user's answer to its card would otherwise hold off every read.
  wake: async (productId, event) => {
    const { roleWakes } = await import("./role-wakes");
    return await roleWakes.wakeRole({ altitude: "product", id: productId }, "security_lead", {
      label: OPS_REFERENCE_LABEL,
      task: OPS_REFERENCE_WAKE_TASK,
      attended: false,
      replaceIfLive: true,
      scheduled: true,
      event,
    });
  },
  ifStartFails: (sessionId, undo) => {
    void import("./role-wakes").then(({ roleWakes }) => roleWakes.ifWokenStartFails(sessionId, undo)).catch((e) => log.warn("ops-reference-sweep", `${sessionId}'s failed start won't put its stamp back`, e));
  },
};

/**
 * One product's tick, given its Ops reference: the read the wake carried, or
 * null where none was due or the wake didn't go.
 */
export async function tickProduct(product: Product, documentId: string, now: Date, world: OpsReferenceWorld = managerWorld): Promise<OpsReferenceRead | null> {
  if (!product.rolesOn.includes("security_lead")) return null;
  const latest = await latestDocVersion(documentId);
  if (!latest) return null;
  const read = await getOpsReferenceRead(product.id);
  // A reference made afresh in place of another is read from its first version.
  const readUpTo = read?.documentId === documentId ? read.readVersion : 0;
  if (latest.version <= readUpTo) return null;
  if (read && now.getTime() - Date.parse(read.wokenAt) < OPS_REFERENCE_DAY_MS - OPS_REFERENCE_SLACK_MS) return null;
  const at = now.toISOString();
  const before = read && { documentId: read.documentId, fromVersion: read.fromVersion, readVersion: read.readVersion, wokenAt: read.wokenAt };
  const next: OpsReferenceRead = { productId: product.id, documentId, fromVersion: readUpTo, readVersion: latest.version, wokenAt: at };
  await stampOpsReferenceRead(next);
  const told: ToldStamp = { kind: "ops-reference", document: documentId, to: latest.version, at, before };
  const woke = await world.wake(product.id, withStamp("ops_reference_wake", { document: documentId, from: readUpTo, to: latest.version }, told)).catch((e: unknown) => {
    log.error("ops-reference-sweep", `waking ${product.slug}'s Security lead for its Ops reference failed`, e);
    return { ok: false as const, reason: "failed" };
  });
  if (!woke.ok) {
    await unstampOpsReferenceRead(product.id, at, before);
    return null;
  }
  if (woke.sessionId) world.ifStartFails(woke.sessionId, async () => void (await unstampOpsReferenceRead(product.id, at, before)));
  return next;
}

/** One tick: each product's Ops reference read, where one is due. */
export async function sweepOpsReferences(now: Date = new Date(), world: OpsReferenceWorld = managerWorld): Promise<OpsReferenceRead[]> {
  const references = await listOpsReferences();
  if (references.length === 0) return [];
  const byProduct = new Map(references.map((r) => [r.productId, r.documentId]));
  const woken: OpsReferenceRead[] = [];
  for (const product of await listProducts("active")) {
    const documentId = byProduct.get(product.id);
    if (!documentId) continue;
    try {
      const read = await tickProduct(product, documentId, now, world);
      if (!read) continue;
      woken.push(read);
      log.info("ops-reference-sweep", `${product.slug}: the Security lead woken for its Ops reference, versions ${read.fromVersion + 1} to ${read.readVersion}`);
    } catch (e) {
      log.error("ops-reference-sweep", `the Ops reference read failed on ${product.slug}`, e);
    }
  }
  return woken;
}

/** The sweep's clock, started from `instrumentation.ts` beside the others. */
export const opsReferenceClock: ClockSpec = {
  name: "ops reference sweep",
  everyMs: OPS_REFERENCE_SWEEP_MS,
  tick: async (now) => void (await sweepOpsReferences(now)),
};
