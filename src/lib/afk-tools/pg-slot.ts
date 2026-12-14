import { z } from "zod";
import { kubeAs, type Ran } from "../delivery/exec";
import type { ReplicationSlot } from "../store/replication-slots";
import { type Call, CLUSTER, clusterBar, firstRefusal, type Kube, PG_CLUSTER, type PgCluster, readCluster, rounds, seconds, WAITS, type Waits } from "./pg-cluster";
import { arg, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * `remake-pg-slot` (AFK-14112): drops a replica's lost `_cnpg_` slot on the
 * hub's afk-pg and makes it again by CloudNativePG's own switch:
 * `replicationSlots.highAvailability.enabled` false, which drops every
 * inactive HA slot, then true, which makes them again. It runs as afk-pg's
 * slot keeper (deploy/cluster-base/pg-replica-tools.yaml), whose Role gets
 * and patches Cluster afk-pg alone and whose admission policy admits a change
 * to that one field. No Postgres login can only drop a slot: one with
 * REPLICATION can also decode every change under CloudNativePG's
 * `wal_level=logical`. It reads the slots through the board's own
 * connection, as the hub's stream reading does (`../hub-pg-stream.ts`), since
 * on the hub's step afk-pg is the board's own store. Only on the user's yes,
 * as `pg-cluster.ts` says.
 */

/** The replica `slot` is named for, or null: CloudNativePG names a replica's slot its prefix and the instance's name, dashes as underscores. */
function replicaOf(c: PgCluster, prefix: string, slot: string): string | null {
  const { currentPrimary, instanceNames = [] } = c.status ?? {};
  return instanceNames.find((n) => n !== currentPrimary && `${prefix}${n.replace(/-/g, "_")}` === slot) ?? null;
}

/** Why the slots as read bar dropping `slot`: missing, active, or not the only inactive one. */
function slotsBar(slots: ReplicationSlot[], slot: string, replica: string): string | null {
  const found = slots.find((s) => s.name === slot);
  const others = slots.filter((s) => s.name !== slot && !s.active);
  return firstRefusal([
    () => (found ? null : `the primary has no slot ${slot}`),
    () => (found!.active ? `${slot} is active: ${replica} streams on it` : null),
    () => (others.length ? `${others.map((s) => s.name).join(" and ")} ${others.length === 1 ? "is" : "are"} inactive too, and the operator's switch drops every inactive HA slot, not ${slot} alone` : null),
  ]);
}

/** Why `slot` may not be dropped at `c` and `slots` (the primary's `_cnpg_` slots), or null. */
export function slotRefusal(c: PgCluster, slots: ReplicationSlot[], slot: string): string | null {
  const ha = c.spec?.replicationSlots?.highAvailability;
  const prefix = ha?.slotPrefix ?? "_cnpg_";
  const replicas = () => (c.status?.instanceNames ?? []).filter((n) => n !== c.status?.currentPrimary).join(", ") || "none";
  return firstRefusal([
    () => clusterBar(c),
    () => (ha?.enabled === true ? null : `Cluster ${PG_CLUSTER}'s HA replication slots are off, so the operator makes none to drop; a call with apply turns them on first`),
    () => (slot.startsWith(prefix) ? null : `${slot} is no HA slot of Cluster ${PG_CLUSTER}, whose slots are named ${prefix}<instance>`),
    () => (replicaOf(c, prefix, slot) ? null : `${slot} names no replica of Cluster ${PG_CLUSTER} (${replicas()})`),
    () => slotsBar(slots, slot, replicaOf(c, prefix, slot)!),
  ]);
}

const slotState = (s: ReplicationSlot) => `${s.name}, ${s.active ? "active" : "inactive"}, wal_status ${s.walStatus ?? "none"}${s.invalidationReason ? `, ${s.invalidationReason}` : ""}`;

const switchTo = (on: boolean) => JSON.stringify({ spec: { replicationSlots: { highAvailability: { enabled: on } } } });

/** Reads `read` `waits` apart until `seen` holds of an answer, which it returns, or until the wait ends (undefined); a failed read counts as not yet. */
async function until<T>(read: () => Promise<ReplicationSlot[]>, seen: (slots: ReplicationSlot[]) => T | undefined, waits: Waits): Promise<T | undefined> {
  for (let round = 0; round < rounds(waits); round++) {
    await waits.sleep(waits.everyMs);
    const got = await read().then(seen, () => undefined);
    if (got !== undefined) return got;
  }
  return undefined;
}

/** Turns the HA slots on, up to five times, until a read of the Cluster shows them on; why not where it never does. */
async function turnOn(k: Kube, namespace: string, waits: Waits): Promise<string | null> {
  let why = "the Cluster read them off";
  for (let tries = 0; tries < 5; tries++) {
    if (tries) await waits.sleep(waits.everyMs);
    const patched = await k(["-n", namespace, "patch", CLUSTER, PG_CLUSTER, "--type=merge", "-p", switchTo(true)]);
    const back = patched.ok ? await readCluster(k, namespace) : patched.out.slice(-300);
    if (typeof back !== "string" && back.spec?.replicationSlots?.highAvailability?.enabled === true) return null;
    why = typeof back === "string" ? back : "the Cluster read them off";
  }
  return why;
}

const LEFT_OFF = `so Cluster ${PG_CLUSTER} is left with HA replication slots off and keeps no slot for any replica. Call this tool again with apply: while the Cluster reads them off, it only turns them on.`;

/** The answer where turning the HA slots on, after `said`, came out `notOn` (null: they read on). */
function onAnswer(said: string[], notOn: string | null, done: string): AfkResult {
  if (notOn) return { code: 1, out: [...said, `turning the HA slots on failed (${notOn}), ${LEFT_OFF}`].join("\n") };
  return { code: 0, out: [...said, done].join("\n") };
}

/**
 * A Cluster read with its HA slots off, as a call that stopped part way
 * leaves it: the call drops nothing and only turns them on, on the user's
 * yes, so the operator makes each replica's slot again.
 */
async function restoreOn({ k, namespace, apply, waits = WAITS }: Call): Promise<AfkResult> {
  const read = `Cluster ${PG_CLUSTER}'s HA replication slots read off, so it keeps no slot for any replica and nothing is dropped`;
  if (!apply) return { code: 0, out: `${read}: would turn them on, so the operator makes each replica's slot again; a dry run, nothing changed. apply does it, on the user's yes.` };
  return onAnswer([read], await turnOn(k, namespace, waits), `turned them on, which the Cluster reads; the operator makes each replica's slot again`);
}

/** The Cluster and the slot `slot` as read, or what the call answers where it drops nothing: a failed read, HA slots off, a refusal or a dry run. */
async function slotPlan(call: Call, read: () => Promise<ReplicationSlot[]>, slot: string): Promise<ReplicationSlot | AfkResult> {
  const c = await readCluster(call.k, call.namespace);
  if (typeof c === "string") return { code: 1, out: `${c}, so nothing was changed` };
  if (c.spec?.replicationSlots?.highAvailability?.enabled === false) return restoreOn(call);
  return dropPlan(c, read, slot, call.apply);
}

/** The slot a drop would take at `c`, or the answer where it takes none: the slots unread, a refusal or a dry run. */
async function dropPlan(c: PgCluster, read: () => Promise<ReplicationSlot[]>, slot: string, apply: boolean): Promise<ReplicationSlot | AfkResult> {
  const slots = await read().catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
  if (typeof slots === "string") return { code: 1, out: `the primary's replication slots couldn't be read, so nothing was changed: ${slots}` };
  const refused = slotRefusal(c, slots, slot);
  if (refused) return { code: 1, out: `refused: ${refused}. Nothing was changed.` };
  const was = slots.find((s) => s.name === slot)!;
  if (apply) return was;
  return { code: 0, out: `would drop ${slotState(was)}, by turning Cluster ${PG_CLUSTER}'s HA replication slots off and on again; a dry run, nothing changed. apply does it, on the user's yes.` };
}

/**
 * The answer where the off patch answered a failure: a patch that timed out
 * may still have taken, so the Cluster is read again, and where it doesn't
 * read the slots on, they are turned on as after a drop.
 */
async function offFailed({ k, namespace, waits = WAITS }: Call, off: Ran, said: string[]): Promise<AfkResult> {
  const failed = `turning the HA slots off answered a failure (${off.out.slice(-500)})`;
  const now = await readCluster(k, namespace);
  if (typeof now !== "string" && now.spec?.replicationSlots?.highAvailability?.enabled === true) return { code: off.code ?? 1, out: [...said, `${failed}, and the Cluster reads them on, so nothing was changed`].join("\n") };
  const how = typeof now === "string" ? `and ${now}` : "but the Cluster reads them off";
  const answer = onAnswer([...said, `${failed}, ${how}, so they are turned on again`], await turnOn(k, namespace, waits), `turned them on again, which the Cluster reads; nothing was dropped`);
  return { ...answer, code: 1 };
}

/**
 * One remake of `slot`, with `k` reaching the step's namespace as the slot
 * keeper and `read` the primary's slots; `apply` false reads and says. Once
 * the switch may be off, it is turned on again whatever else happens, and
 * the call reports done only once a read of the Cluster shows it on. A
 * Cluster that already reads it off is only turned on (`restoreOn`).
 */
export async function remakeSlot(call: Call, read: () => Promise<ReplicationSlot[]>, slot: string): Promise<AfkResult> {
  const { k, namespace, waits = WAITS } = call;
  const was = await slotPlan(call, read, slot);
  if ("code" in was) return was;
  const said = [`read ${slotState(was)}`];
  const off = await k(["-n", namespace, "patch", CLUSTER, PG_CLUSTER, "--type=merge", "-p", switchTo(false)]);
  if (!off.ok) return offFailed(call, off, said);
  said.push(`turned Cluster ${PG_CLUSTER}'s HA replication slots off`);
  const gone = await dropped(read, slot, waits);
  said.push(gone.said);
  // On again whatever came of the drop, since a Cluster left with them off keeps no slot for any replica.
  const on = onAnswer(said, await turnOn(k, namespace, waits), `turned them on again, which the Cluster reads`);
  if (on.code) return on;
  const after = gone.ok ? await remade(read, slot, waits) : { ok: false, said: `${slot} wasn't dropped: read afk-pg's operator log for why.` };
  return { code: after.ok ? 0 : 1, out: [on.out, after.said].join("\n") };
}

/** Whether the operator dropped `slot` within the wait, as read. */
async function dropped(read: () => Promise<ReplicationSlot[]>, slot: string, waits: Waits): Promise<{ ok: boolean; said: string }> {
  const gone = await until(read, (now) => (now.some((s) => s.name === slot) ? undefined : true), waits);
  return gone ? { ok: true, said: `the operator dropped ${slot}` } : { ok: false, said: `${slot} still stood after ${seconds(waits)}s` };
}

/** Whether the operator made `slot` again within the wait, as read. */
async function remade(read: () => Promise<ReplicationSlot[]>, slot: string, waits: Waits): Promise<{ ok: boolean; said: string }> {
  const made = await until(read, (now) => now.find((s) => s.name === slot), waits);
  return made ? { ok: true, said: `the operator made ${slotState(made)}` } : { ok: false, said: `the operator hadn't made ${slot} again within ${seconds(waits)}s` };
}

const SLOT = "_cnpg_[a-z0-9_]{1,60}";

export const remakePgSlot: AfkTool<Record<string, never>> = {
  name: "remake-pg-slot",
  summary:
    "Drops one replica's inactive _cnpg_ slot on afk-pg's primary and makes it again, by turning Cluster afk-pg's HA replication slots off and on (CloudNativePG drops every inactive HA slot, and makes them again); refused for an active slot, or where another is inactive. Where the Cluster already reads its HA slots off, it only turns them on. A dry run unless apply, which asks the user.",
  config: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  needs: "kubernetes",
  credential: "scoped",
  helm: true,
  args: () => ({
    slot: arg("string", "The replica's slot, _cnpg_ and the instance's name: _cnpg_afk_pg_1", { required: true, pattern: SLOT }),
    apply: arg("boolean", "Drop and remake the slot, rather than say what would happen", { ask: true }),
  }),
  describe: () => ["drops one inactive _cnpg_ slot of Cluster afk-pg in the step's namespace and makes it again, by its HA slot switch, or only turns that switch on where it reads off; reads the slots through the board's own store"],
  async run(r: AfkRun<Record<string, never>>): Promise<AfkResult> {
    const slot = String(r.args.slot ?? "");
    if (!new RegExp(`^${SLOT}$`).test(slot)) return { code: 1, out: `slot ${slot || "(none)"} names no _cnpg_ slot` };
    const { replicaSlots } = await import("../store/bound/replication-slots");
    return kubeAs({ context: r.place.context!, credential: r.place.credential }, (k) => remakeSlot({ k, namespace: r.place.namespace!, apply: r.args.apply === true }, replicaSlots, slot));
  },
};
