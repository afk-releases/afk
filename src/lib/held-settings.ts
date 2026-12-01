import { type InboxItem } from "./domain/activity";
import { ROLE_OR_GROUP_LABEL, type ApproverGroup, type GateState, type HeldSetting } from "./domain/delivery-chains";
import { type Actor, type RoleScope } from "./domain/jobs";
import { PROVIDER_ONLY_KEY, asRoleAt, gateState, neededAt, neededKey, recordDecision, voteOnGate } from "./approvals";
import { macPerson } from "./people";
import { loadRoleWorld, providerName, scopeKey } from "./roles";
import { holdKey, holdOn } from "./guardrails/hold";
import { RETENTION_MAX_MONTHS, RETENTION_MIN_MONTHS, RETENTION_SETTING, retentionMonths, retentionMonthsOf } from "./retention";
import { asApprover } from "./approvals";
import { ciKey, describeSpec } from "./gateway/allow-list";
import type { AllowListSpec } from "./domain/delivery-chains";
import {
  clearSiemQueue,
  credentialName,
  deleteCredential,
  endpointRefusal,
  headerRefusal,
  readSink,
  settlePendingCredential,
  sinkKey,
  sinkName,
  sinkOf,
  writeCredential,
  type SiemScope,
  type SiemSink,
} from "./siem-export";
import {
  metricsSinkOf,
  metricsSinkRefusal,
  pendingCredential,
  readMetricsSink,
  settlePendingMetricsCredential,
  writeMetricsCredential,
  writeMetricsSink,
  type MetricsSink,
} from "./health-metrics";

/**
 * Held settings (AFK-1041, ADR 0079): a setting that loosens a guardrail is
 * never written by the person who asks for it. Lowering an approvals-needed
 * number, and turning *Roles from ⟨provider⟩ only* on or off, wait in the
 * Inbox for a Guardrail approver other than the asker; their approval
 * writes it, and one Decline settles it. Raising a number tightens, so it
 * takes effect at once.
 *
 * A Mac has one person, so it has no held settings: its numbers stay at 1
 * and it has no provider to lock roles to.
 */

async function db() {
  return { ...(await import("./store/bound/audit")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/egress")), ...(await import("./store/bound/products")), ...(await import("./store/bound/settings")) };
}

/** A scope by name, as a held setting's title says it. */
async function scopeName(scope: RoleScope): Promise<string> {
  const store = await db();
  if (scope.kind === "all") return "All clients";
  if (scope.kind === "client") return (await store.getClient(scope.id))?.name ?? "a client";
  return (await store.getProduct(scope.id))?.name ?? "a product";
}

/** What a held setting asks for, as its title and its audit rows read: "lowering Production approvals on acme-shop to 1". */
export async function heldWhat(h: Pick<HeldSetting, "what" | "scope" | "group" | "value">): Promise<string> {
  if (h.what === "guardrail_hold") return `turning Hold guardrail changes ${h.value} on ${await scopeName(h.scope)}`;
  if (h.what === "egress_add") {
    const e = egressOf(h.value);
    return `adding ${e ? (e.port === 443 ? e.host : `${e.host}:${e.port}`) : "a host"} to ${await scopeName(h.scope)}'s allow-list`;
  }
  if (h.what === "egress_ci") return `turning Reading CI ${h.value} on ${await scopeName(h.scope)}`;
  if (h.what === "provider_only") {
    return `turning Roles from ${providerName()} only ${h.value === "on" ? "on" : "off"}`;
  }
  if (h.what === "record_retention") return `keeping ${monthsSaid(h.value)} of the record`;
  if (h.what === "siem_export") {
    const to = siemChangeOf(h.value)?.sink?.endpoint ?? null;
    const whose = possessive(await scopeName(h.scope));
    return to ? `sending ${whose} record to the SIEM at ${to}` : `stopping ${whose} SIEM export`;
  }
  if (h.what === "metrics_export") {
    const to = metricsChangeOf(h.value)?.sink?.endpoint ?? null;
    return to ? `sending afk's health metrics to the collector at ${to}` : "stopping afk's health metrics";
  }
  const label = ROLE_OR_GROUP_LABEL[h.group!].replace(/ approver$/, "");
  return `lowering ${label} approvals on ${await scopeName(h.scope)} to ${h.value}`;
}

/** "6 months", or "everything" for keep everything. */
export function monthsSaid(v: string | null): string {
  const n = retentionMonthsOf(v);
  return n === null ? "everything" : `${n} month${n === 1 ? "" : "s"}`;
}

export type SettingOutcome =
  | { kind: "set"; needed: number }
  | { kind: "held"; held: HeldSetting }
  | { kind: "error"; status: number; error: string };

/**
 * Set how many different approvers a group needs at a scope: a raise is
 * written at once, a lowering waits for another Guardrail approver. On a
 * Mac, refused: its one person couldn't meet a number above 1.
 */
export async function setApprovalsNeeded(scope: RoleScope, group: ApproverGroup, value: number, person: Actor | null): Promise<SettingOutcome> {
  const world = await loadRoleWorld();
  if (!world.hub) return { kind: "error", status: 409, error: "a Mac has one person, so every approval is theirs and each number stays at 1" };
  if (!Number.isInteger(value) || value < 1 || value > 9) return { kind: "error", status: 400, error: "a number from 1 to 9" };
  if (!person) return { kind: "error", status: 403, error: "sign in to change it" };
  const { needed } = await neededAt(scope, group, world);
  if (value === needed) return { kind: "set", needed };
  const store = await db();
  const label = ROLE_OR_GROUP_LABEL[group].replace(/ approver$/, "");
  const where = await scopeName(scope);
  if (value > needed) {
    await store.setSetting(neededKey(scope, group), String(value));
    await recordDecision({ person, kind: "setting", what: `Raised ${label} approvals on ${where} to ${value}`, scope, world });
    return { kind: "set", needed: value };
  }
  const open = (await store.openHeldSettings()).find((h) => h.what === "approvals_needed" && h.group === group && scopeKey(h.scope) === scopeKey(scope));
  if (open) return { kind: "error", status: 409, error: `lowering ${label} approvals on ${where} already waits for a Guardrail approver` };
  const held = await store.askHeldSetting({ what: "approvals_needed", scope, group, value: String(value), was: String(needed), by: person, byName: person.name });
  await recordDecision({ person, kind: "held", what: `Asked to lower ${label} approvals on ${where} to ${value}`, scope, world });
  return { kind: "held", held };
}

/** Ask to turn *Roles from ⟨provider⟩ only* on or off: always held, either way, and only on a hub. */
export async function askProviderOnly(on: boolean, person: Actor | null): Promise<SettingOutcome> {
  const world = await loadRoleWorld();
  if (!world.hub) return { kind: "error", status: 409, error: "a Mac has no identity provider to lock roles to" };
  if (!person) return { kind: "error", status: 403, error: "sign in to change it" };
  if (!!world.providerOnly === on) return { kind: "error", status: 409, error: `Roles from ${providerName()} only is already ${on ? "on" : "off"}` };
  const store = await db();
  if ((await store.openHeldSettings()).some((h) => h.what === "provider_only")) {
    return { kind: "error", status: 409, error: `a change to Roles from ${providerName()} only already waits for a Guardrail approver` };
  }
  const all: RoleScope = { kind: "all" };
  const held = await store.askHeldSetting({ what: "provider_only", scope: all, group: null, value: on ? "on" : "off", was: on ? "off" : "on", by: person, byName: person.name });
  await recordDecision({ person, kind: "held", what: `Asked to turn Roles from ${providerName()} only ${on ? "on" : "off"}`, scope: all, world });
  return { kind: "held", held };
}

/**
 * A product's *Hold guardrail changes* switch (AFK-1004, ADR 0081): on is
 * written at once; off, which lets guardrail changes land unjudged, waits
 * for a Guardrail approver other than its asker on a hub. A Mac's one
 * person writes either way.
 */
export async function setGuardrailSwitch(productId: string, on: boolean, person: Actor | null): Promise<SettingOutcome | { kind: "switched"; on: boolean }> {
  const world = await loadRoleWorld();
  if ((await holdOn(productId)) === on) return { kind: "switched", on };
  const scope: RoleScope = { kind: "product", id: productId };
  const what = "guardrail_hold";
  const store = await db();
  const label = `Hold guardrail changes on ${await scopeName(scope)}`;
  if (!on && world.hub) {
    if (!person) return { kind: "error", status: 403, error: "sign in to change it" };
    if ((await store.openHeldSettings()).some((h) => h.what === what && scopeKey(h.scope) === scopeKey(scope))) {
      return { kind: "error", status: 409, error: `turning ${label} off already waits for a Guardrail approver` };
    }
    const held = await store.askHeldSetting({ what, scope, group: null, value: "off", was: "on", by: person, byName: person.name });
    await recordDecision({ person, kind: "held", what: `Asked to turn ${label} off`, scope, world });
    return { kind: "held", held };
  }
  if (on) await store.setSetting(holdKey(productId), "on");
  else await store.deleteSetting(holdKey(productId));
  await recordDecision({ person: person ?? (await macPerson()), kind: "setting", what: `Turned ${label} ${on ? "on" : "off"}`, scope, world });
  return { kind: "switched", on };
}

/**
 * How many months of the record this installation keeps (AFK-1063): a
 * number from 3 to 120, or null to keep everything. Keeping less deletes
 * records for good, so on a hub it waits for a Guardrail approver other
 * than its asker; keeping more is written at once. A Mac's one person
 * writes either way.
 */
export async function setRecordRetention(months: number | null, person: Actor | null): Promise<SettingOutcome | { kind: "retained"; months: number | null }> {
  if (months !== null && (!Number.isInteger(months) || months < RETENTION_MIN_MONTHS || months > RETENTION_MAX_MONTHS)) {
    return { kind: "error", status: 400, error: `a number of months from ${RETENTION_MIN_MONTHS} to ${RETENTION_MAX_MONTHS}, or keep everything` };
  }
  const world = await loadRoleWorld();
  const now = await retentionMonths();
  if (now === months) return { kind: "retained", months };
  const store = await db();
  const all: RoleScope = { kind: "all" };
  const value = months === null ? "keep" : String(months);
  const was = now === null ? "keep" : String(now);
  const shortens = months !== null && (now === null || months < now);
  if (shortens && world.hub) {
    if (!person) return { kind: "error", status: 403, error: "sign in to change it" };
    if ((await store.openHeldSettings()).some((h) => h.what === "record_retention")) {
      return { kind: "error", status: 409, error: "a change to how long the record is kept already waits for a Guardrail approver" };
    }
    const held = await store.askHeldSetting({ what: "record_retention", scope: all, group: null, value, was, by: person, byName: person.name });
    await recordDecision({ person, kind: "held", what: `Asked to keep ${monthsSaid(value)} of the record instead of ${monthsSaid(was)}`, scope: all, world });
    return { kind: "held", held };
  }
  if (months === null) await store.deleteSetting(RETENTION_SETTING);
  else await store.setSetting(RETENTION_SETTING, value);
  await recordDecision({ person: person ?? (await macPerson()), kind: "setting", what: `Set the record to keep ${monthsSaid(value)}`, scope: all, world });
  return { kind: "retained", months };
}

/** A SIEM sink's change as a held setting carries it (AFK-1061): the sink it asks for, null for off, and whether a new credential waits with it. */
export interface HeldSiem {
  sink: SiemSink | null;
  credential: "pending" | "keep" | "none";
}

export function siemChangeOf(value: string): HeldSiem | null {
  try {
    return JSON.parse(value) as HeldSiem;
  } catch {
    return null;
  }
}

/** "Acme's", "All clients'". */
function possessive(name: string): string {
  return name.endsWith("s") ? `${name}'` : `${name}'s`;
}

/** A SIEM sink's scope as a role scope: All clients, or its client. */
function siemRoleScope(scope: SiemScope): RoleScope {
  return scope.kind === "all" ? { kind: "all" } : { kind: "client", id: scope.id };
}

/**
 * Turn a SIEM sink on, change it, or turn it off (AFK-1061, ADR 0094). A
 * change of where its records go — on, off, or another endpoint — blinds
 * the SIEM or sends the record somewhere new, so on a hub it waits for a
 * Guardrail approver at its scope other than the asker, and a new
 * credential waits with it in OpenBao, never in the held row. Its
 * installation name, header or credential alone is written at once. A Mac's
 * one person writes either way. `credential` undefined keeps the one held,
 * null drops it.
 */
export async function setSiemSink(
  scope: SiemScope,
  next: SiemSink | null,
  credential: string | null | undefined,
  person: Actor | null,
): Promise<SettingOutcome | { kind: "written"; on: boolean }> {
  if (next) {
    const refused = endpointRefusal(next.endpoint) ?? headerRefusal(next.header);
    if (refused) return { kind: "error", status: 400, error: refused };
    if (next.installation.length > 100) return { kind: "error", status: 400, error: "an installation's name is at most 100 characters" };
  }
  const world = await loadRoleWorld();
  const store = await db();
  const roleScope = siemRoleScope(scope);
  const where = possessive(await scopeName(roleScope));
  const now = await readSink(scope);
  if (!now && !next) return { kind: "written", on: false };
  const moves = (now?.endpoint ?? null) !== (next?.endpoint ?? null);
  if (moves && world.hub) {
    if (!person) return { kind: "error", status: 403, error: "sign in to change it" };
    if ((await store.openHeldSettings()).some((h) => h.what === "siem_export" && scopeKey(h.scope) === scopeKey(roleScope))) {
      return { kind: "error", status: 409, error: `a change to ${where} SIEM export already waits for a Guardrail approver` };
    }
    const value: HeldSiem = { sink: next, credential: credential ? "pending" : credential === null || !next?.header ? "none" : "keep" };
    const held = await store.askHeldSetting({ what: "siem_export", scope: roleScope, group: null, value: JSON.stringify(value), was: JSON.stringify({ sink: now, credential: "keep" }), by: person, byName: person.name });
    if (credential) await writeCredential(credentialName({ pending: held.id }), credential);
    await recordDecision({
      person,
      kind: "held",
      what: next ? `Asked to send ${where} record to the SIEM at ${next.endpoint}` : `Asked to stop ${where} SIEM export`,
      scope: roleScope,
      world,
    });
    return { kind: "held", held };
  }
  await writeSiem(scope, next, credential);
  await recordDecision({
    person: person ?? (await macPerson()),
    kind: "setting",
    what: !next ? `Stopped ${where} SIEM export` : moves ? `Sent ${where} record to the SIEM at ${next.endpoint}` : `Changed ${where} SIEM export`,
    scope: roleScope,
    world,
  });
  return { kind: "written", on: !!next };
}

/** Write a sink, or take it off and drop what it still owed. */
async function writeSiem(scope: SiemScope, next: SiemSink | null, credential: string | null | undefined): Promise<void> {
  const store = await db();
  if (!next) {
    await store.deleteSetting(sinkKey(scope));
    await clearSiemQueue(sinkName(scope));
    await deleteCredential(credentialName(scope));
    return;
  }
  if (credential) await writeCredential(credentialName(scope), credential);
  else if (credential === null || !next.header) await deleteCredential(credentialName(scope));
  await store.setSetting(sinkKey(scope), JSON.stringify(next));
}

/** The health metrics' change as a held setting carries it (AFK-2223): the sink it asks for, null for off, and whether a new credential waits with it. */
export interface HeldMetrics {
  sink: MetricsSink | null;
  credential: "pending" | "keep" | "none";
}

export function metricsChangeOf(value: string): HeldMetrics | null {
  try {
    return JSON.parse(value) as HeldMetrics;
  } catch {
    return null;
  }
}

/**
 * Turn the health metrics on, change them, or turn them off (AFK-2223), at
 * All clients. Their figures carry no content, but a change of where they go
 * (on, off, or another endpoint) blinds whoever is on call or sends afk's
 * figures somewhere new, so on a hub it waits for a Guardrail approver other
 * than the asker, as a SIEM sink's does, and a new credential waits with it
 * in OpenBao. Its installation name, header or credential alone is written
 * at once. A Mac's one person writes either way. `credential` undefined
 * keeps the one held, null drops it.
 */
export async function setMetricsSink(next: MetricsSink | null, credential: string | null | undefined, person: Actor | null): Promise<SettingOutcome | { kind: "written"; on: boolean }> {
  if (next) {
    const refused = metricsSinkRefusal(next);
    if (refused) return { kind: "error", status: 400, error: refused };
  }
  const world = await loadRoleWorld();
  const store = await db();
  const all: RoleScope = { kind: "all" };
  const now = await readMetricsSink();
  if (!now && !next) return { kind: "written", on: false };
  const moves = (now?.endpoint ?? null) !== (next?.endpoint ?? null);
  if (moves && world.hub) {
    if (!person) return { kind: "error", status: 403, error: "sign in to change it" };
    if ((await store.openHeldSettings()).some((h) => h.what === "metrics_export")) {
      return { kind: "error", status: 409, error: "a change to the health metrics already waits for a Guardrail approver" };
    }
    const value: HeldMetrics = { sink: next, credential: credential ? "pending" : credential === null || !next?.header ? "none" : "keep" };
    const held = await store.askHeldSetting({ what: "metrics_export", scope: all, group: null, value: JSON.stringify(value), was: JSON.stringify({ sink: now, credential: "keep" }), by: person, byName: person.name });
    if (credential) await writeMetricsCredential(pendingCredential(held.id), credential);
    await recordDecision({
      person,
      kind: "held",
      what: next ? `Asked to send afk's health metrics to the collector at ${next.endpoint}` : "Asked to stop afk's health metrics",
      scope: all,
      world,
    });
    return { kind: "held", held };
  }
  await writeMetricsSink(next, credential);
  await recordDecision({
    person: person ?? (await macPerson()),
    kind: "setting",
    what: !next ? "Stopped afk's health metrics" : moves ? `Sent afk's health metrics to the collector at ${next.endpoint}` : "Changed afk's health metrics",
    scope: all,
    world,
  });
  return { kind: "written", on: !!next };
}

/** An allow-list addition as a held setting carries it (AFK-1006). */
export interface HeldEgress {
  host: string;
  port: number;
  spec: AllowListSpec;
  why: string;
}

function egressOf(value: string): HeldEgress | null {
  try {
    return JSON.parse(value) as HeldEgress;
  } catch {
    return null;
  }
}

/** Whether a person may change a product's allow-list directly: a Guardrail approver there, or a Mac's one person. */
async function egressRefusal(productId: string, person: Actor | null): Promise<string | null> {
  const world = await loadRoleWorld();
  if (!world.hub) return null;
  if (!person) return "sign in to change it";
  return asApprover(world, person.id, "guardrail", { kind: "product", id: productId }) ? null : "only a Guardrail approver changes an allow-list";
}

/**
 * A person adds a host to a product's allow-list (AFK-1006). It widens what
 * its sessions reach, so on a hub it waits for a Guardrail approver other
 * than the asker; a Mac's one person writes it at once.
 */
export async function addEgressByPerson(productId: string, e: HeldEgress, person: Actor | null): Promise<SettingOutcome | { kind: "written" }> {
  const refused = await egressRefusal(productId, person);
  if (refused) return { kind: "error", status: 403, error: refused };
  const world = await loadRoleWorld();
  const store = await db();
  const scope: RoleScope = { kind: "product", id: productId };
  const where = `${e.port === 443 ? e.host : `${e.host}:${e.port}`} to ${await scopeName(scope)}'s allow-list`;
  const current = await store.getEgressEntry(productId, e.host, e.port);
  if (world.hub) {
    if ((await store.openHeldSettings()).some((h) => h.what === "egress_add" && scopeKey(h.scope) === scopeKey(scope) && egressOf(h.value)?.host === e.host && egressOf(h.value)?.port === e.port)) {
      return { kind: "error", status: 409, error: `adding ${where} already waits for a Guardrail approver` };
    }
    const held = await store.askHeldSetting({ what: "egress_add", scope, group: null, value: JSON.stringify(e), was: current ? JSON.stringify(current) : "", by: person!, byName: person!.name });
    await recordDecision({ person: person!, kind: "held", what: `Asked to add ${where}`, scope, world });
    return { kind: "held", held };
  }
  const by = person ?? (await macPerson());
  await store.putEgressEntry(productId, e.host, e.port, e.spec, e.why, by?.name ?? "afk");
  await recordDecision({ person: by, kind: "setting", what: `Added ${where}`, scope, world });
  return { kind: "written" };
}

/** Reading CI on a product: on widens, so it waits on a hub; off is written at once. */
export async function setReadingCi(productId: string, on: boolean, person: Actor | null): Promise<SettingOutcome | { kind: "switched"; on: boolean }> {
  const refused = await egressRefusal(productId, person);
  if (refused) return { kind: "error", status: 403, error: refused };
  const store = await db();
  const now = (await store.getSetting(ciKey(productId))) === "on";
  if (now === on) return { kind: "switched", on };
  const world = await loadRoleWorld();
  const scope: RoleScope = { kind: "product", id: productId };
  const label = `Reading CI on ${await scopeName(scope)}`;
  if (on && world.hub) {
    if ((await store.openHeldSettings()).some((h) => h.what === "egress_ci" && scopeKey(h.scope) === scopeKey(scope))) {
      return { kind: "error", status: 409, error: `turning ${label} on already waits for a Guardrail approver` };
    }
    const held = await store.askHeldSetting({ what: "egress_ci", scope, group: null, value: "on", was: "off", by: person!, byName: person!.name });
    await recordDecision({ person: person!, kind: "held", what: `Asked to turn ${label} on`, scope, world });
    return { kind: "held", held };
  }
  if (on) await store.setSetting(ciKey(productId), "on");
  else await store.deleteSetting(ciKey(productId));
  if (on) await refreshCi(productId);
  await recordDecision({ person: person ?? (await macPerson()), kind: "setting", what: `Turned ${label} ${on ? "on" : "off"}`, scope, world });
  return { kind: "switched", on };
}

async function refreshCi(productId: string): Promise<void> {
  const { refreshCiToken } = await import("./gateway/ci-token");
  await refreshCiToken(productId, Date.now(), true).catch(() => null);
}

/** The gate a held setting's approvals count towards. */
async function gateOf(h: HeldSetting) {
  return {
    key: `held:${h.id}`,
    group: "guardrail" as const,
    scope: h.scope,
    what: `${await heldWhat(h)}, asked for by ${h.askedByName}`,
    on: null,
    notBy: h.askedBy?.id ?? null,
  };
}

/** Write what a held setting asks for. */
async function apply(h: HeldSetting): Promise<void> {
  const store = await db();
  if (h.what === "egress_add" && h.scope.kind === "product") {
    const e = egressOf(h.value);
    if (e) await store.putEgressEntry(h.scope.id, e.host, e.port, e.spec, e.why, h.askedByName);
    return;
  }
  if (h.what === "egress_ci" && h.scope.kind === "product") {
    await store.setSetting(ciKey(h.scope.id), "on");
    await refreshCi(h.scope.id);
    return;
  }
  if (h.what === "guardrail_hold" && h.scope.kind === "product") {
    const key = holdKey(h.scope.id);
    if (h.value === "on") await store.setSetting(key, "on");
    else await store.deleteSetting(key);
    return;
  }
  if (h.what === "provider_only") {
    if (h.value === "on") await store.setSetting(PROVIDER_ONLY_KEY, "on");
    else await store.deleteSetting(PROVIDER_ONLY_KEY);
    return;
  }
  if (h.what === "record_retention") {
    if (retentionMonthsOf(h.value) === null) await store.deleteSetting(RETENTION_SETTING);
    else await store.setSetting(RETENTION_SETTING, h.value);
    return;
  }
  if (h.what === "siem_export" && h.scope.kind !== "product") {
    const change = siemChangeOf(h.value);
    const scope: SiemScope = h.scope.kind === "all" ? { kind: "all" } : { kind: "client", id: h.scope.id };
    if (!change) return;
    if (change.credential === "pending") await settlePendingCredential(h.id, scope);
    await writeSiem(scope, change.sink ? sinkOf(JSON.stringify(change.sink)) : null, change.credential === "none" ? null : undefined);
    return;
  }
  if (h.what === "metrics_export") {
    const change = metricsChangeOf(h.value);
    if (!change) return;
    if (change.credential === "pending") await settlePendingMetricsCredential(h.id, true);
    await writeMetricsSink(change.sink ? metricsSinkOf(JSON.stringify(change.sink)) : null, change.credential === "none" ? null : undefined);
    return;
  }
  await store.setSetting(neededKey(h.scope, h.group!), h.value);
}

export type HeldAnswer =
  | { kind: "refused"; status: number; error: string }
  | { kind: "waiting"; state: GateState }
  | { kind: "settled"; held: HeldSetting };

/**
 * A Guardrail approver's answer to a held setting: refused for the asker
 * and anyone outside the group; a Decline settles it; enough approvals
 * write it.
 */
export async function answerHeld(id: string, person: Actor | null, approve: boolean, note: string | null): Promise<HeldAnswer> {
  const store = await db();
  const h = await store.getHeldSetting(id);
  if (!h || h.settledAt) return { kind: "refused", status: 409, error: "that change is no longer waiting for an answer" };
  const verdict = await voteOnGate(await gateOf(h), person, approve ? "approve" : "decline", { kind: "held", note });
  if (verdict.kind === "refused") return { kind: "refused", status: 403, error: verdict.reason };
  if (verdict.kind === "waiting") return { kind: "waiting", state: verdict.state };
  const by = verdict.kind === "declined" ? verdict.by : (person ?? (await macPerson()));
  const settled = await store.settleHeldSetting(id, verdict.kind === "go" ? "approved" : "declined", by, note);
  if (!settled) return { kind: "refused", status: 409, error: "that change is no longer waiting for an answer" };
  if (verdict.kind === "go") await apply(settled);
  else if (settled.what === "siem_export") await settlePendingCredential(settled.id, null);
  else if (settled.what === "metrics_export") await settlePendingMetricsCredential(settled.id, false);
  return { kind: "settled", held: settled };
}

/** The asker takes back a held setting nobody has settled. */
export async function withdrawHeld(id: string, person: Actor | null): Promise<HeldAnswer> {
  const store = await db();
  const h = await store.getHeldSetting(id);
  if (!h || h.settledAt) return { kind: "refused", status: 409, error: "that change is no longer waiting for an answer" };
  if (!person || h.askedBy?.id !== person.id) return { kind: "refused", status: 403, error: `only ${h.askedByName}, who asked for it, can withdraw it` };
  const settled = await store.settleHeldSetting(id, "withdrawn", person, null);
  if (!settled) return { kind: "refused", status: 409, error: "that change is no longer waiting for an answer" };
  if (settled.what === "siem_export") await settlePendingCredential(settled.id, null);
  if (settled.what === "metrics_export") await settlePendingMetricsCredential(settled.id, false);
  const world = await loadRoleWorld();
  await recordDecision({ person, kind: "held", what: `Withdrew ${await heldWhat(h)}`, scope: h.scope, world, as: asRoleAt(world, person.id, h.scope) });
  return { kind: "settled", held: settled };
}

/** Each open held setting as an Inbox item, addressed to the Guardrail approvers at its scope but its asker (`inbox-address.ts`). */
export async function heldItems(): Promise<InboxItem[]> {
  const store = await db();
  const open = await store.openHeldSettings();
  if (!open.length) return [];
  const world = await loadRoleWorld();
  const items: InboxItem[] = [];
  for (const h of open) {
    const product = h.scope.kind === "product" ? await store.getProduct(h.scope.id) : null;
    // A change at a client is that client's (AFK-2031): its scope reads off the item, as every other item's does.
    const client = h.scope.kind === "client" ? await store.getClient(h.scope.id) : null;
    const what = await heldWhat(h);
    items.push({
      key: `held:${h.id}`,
      kind: "held",
      ref: null,
      title: what.charAt(0).toUpperCase() + what.slice(1),
      product: product ? { id: product.id, name: product.name } : null,
      client: client ? { id: client.id, name: client.name } : null,
      from: { lead: h.askedByName, trail: null },
      subject: what.charAt(0).toUpperCase() + what.slice(1),
      snippet: `Asked for by ${h.askedByName}`,
      count: 1,
      at: h.askedAt,
      due: null,
      unblocks: [],
      behind: 0,
      unread: true,
      settled: null,
      held: {
        id: h.id,
        what: h.what,
        group: h.group,
        value: h.value,
        was: h.was,
        scope: await scopeName(h.scope),
        askedBy: h.askedBy,
        askedByName: h.askedByName,
        state: await gateState(`held:${h.id}`, "guardrail", h.scope, world),
        ...(h.what === "siem_export"
          ? { siem: { to: siemChangeOf(h.value)?.sink?.endpoint ?? null, from: siemChangeOf(h.was)?.sink?.endpoint ?? null } }
          : {}),
        ...(h.what === "metrics_export"
          ? { metrics: { to: metricsChangeOf(h.value)?.sink?.endpoint ?? null, from: metricsChangeOf(h.was)?.sink?.endpoint ?? null } }
          : {}),
        ...(h.what === "egress_add" && egressOf(h.value)
          ? (() => {
              const e = egressOf(h.value)!;
              return { egress: { host: e.host, port: e.port, lines: describeSpec(e.spec, e.port), why: e.why } };
            })()
          : {}),
      },
    });
  }
  return items;
}
