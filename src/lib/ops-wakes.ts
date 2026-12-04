import { getDoc, opsPolicyFor, opsPolicyReadings } from "./store/bound/docs";
import { listExpiries } from "./store/bound/expiries";
import { lastOpsWake, lastPassedRehearsal, lastRehearsal, noteStgCommit, opsWokenAmong, opsWokenFor } from "./store/bound/ops";
import { listProducts } from "./store/bound/products";
import { type ExpiryRow } from "./store/expiries";
import { type OpsWakeKind, type Rehearsal } from "./store/ops";
import type { DocMeta } from "./domain/documents";
import type { Product } from "./domain/products";
import { readHealthCommit } from "./health-wait";
import { carriesCommit } from "./place-carries";
import { promotionWindowOpen } from "./delivery/window";
import { parseOpsSchedule } from "./ops-schedule";
import type { OpsSchedule, SoakLine } from "./ops-schedule-types";
import type { OpsPolicyReading, OpsPolicyStatus } from "./ops-wakes-types";
export type { OpsPolicyStatus } from "./ops-wakes-types";
export type { OpsPolicyReading } from "./ops-wakes-types";

/**
 * What the ops manager's three scheduled wakes read (AFK-440): the release
 * train, the expiry register and the restore-rehearsal schedule, each judged
 * against the accepted Ops policy's `ops-schedule` block. The sweep wakes on
 * `due`; the role's read tools hand the same reading back whole, so what
 * woke it and what it reads once awake never differ.
 *
 * Apart from the sweep, so the tool surface reaches these without importing
 * the session manager — the split `alert-poll-logic.ts` already makes.
 */

/** What these readers need of the store and the network — the suite hands in a scratch store and stubbed tiers. */
export interface OpsWorld {
  opsPolicyFor: (productId: string) => Promise<DocMeta | null>;
  getDoc: (id: string) => Promise<{ content: string } | null>;
  noteStgCommit: (productId: string, commit: string, at?: string) => Promise<string>;
  opsWokenFor: (productId: string, kind: OpsWakeKind, subject: string, since?: string | null) => Promise<boolean>;
  /** Which of `subjects` `opsWokenFor` answers true for without a `since`, in one read (AFK-13014). */
  opsWokenAmong: (productId: string, kind: OpsWakeKind, subjects: string[]) => Promise<Set<string>>;
  lastOpsWake: (productId: string, kind: OpsWakeKind) => Promise<{ wokenAt: string } | null>;
  listExpiries: (productId?: string) => Promise<ExpiryRow[]>;
  /** Every product with its client, for the pairs `readExpiries` marks. */
  listProducts: () => Promise<Pick<Product, "id" | "name" | "clientId">[]>;
  lastRehearsal: (productId: string) => Promise<Rehearsal | null>;
  lastPassedRehearsal: (productId: string) => Promise<Rehearsal | null>;
  readHealthCommit: (url: string) => Promise<string | null>;
  carriesCommit: (deployed: string, awaited: string, checkouts: string[]) => Promise<boolean>;
  /**
   * The journey gates on the product's production step (AFK-1867): null where
   * no chain step names them; otherwise what holds a build there, null once
   * both are met. Absent where a world has none, as no gates.
   */
  journeyHold?: (productId: string) => Promise<((build: string) => Promise<string | null>) | null>;
  /**
   * The time the ops manager's reads take as now: absent, the wall clock.
   * The eval suite pins it, so a generated mock reads the same at any hour (AFK-6232).
   */
  now?: () => Date;
}

/** `OpsWorld` as the platform runs it: the process-wide store, and the tiers' real `/health`. */
export const platformOpsWorld: OpsWorld = {
  opsPolicyFor,
  getDoc,
  noteStgCommit,
  opsWokenFor,
  opsWokenAmong,
  lastOpsWake,
  listExpiries,
  listProducts,
  journeyHold: async (productId) => (await import("./delivery/journeys-gates")).journeyHold(productId),
  lastRehearsal,
  lastPassedRehearsal,
  readHealthCommit,
  carriesCommit,
};

/** The product's Ops policy, and its `ops-schedule` block where it has one. */
export async function readOpsPolicy(productId: string, world: Pick<OpsWorld, "opsPolicyFor" | "getDoc">): Promise<OpsPolicyReading> {
  const meta = await world.opsPolicyFor(productId);
  if (!meta) return NO_POLICY;
  return readingOf(meta, parseOpsSchedule((await world.getDoc(meta.id))?.content ?? ""));
}

/** The place's own `soak:` line in the product's accepted Ops policy, or null where it has none. */
export async function soakLineFor(productId: string, target: string): Promise<SoakLine | null> {
  const policy = await readOpsPolicy(productId, platformOpsWorld);
  if (policy.status !== "accepted" || !policy.schedule) return null;
  return policy.schedule.soaks.find((s) => s.target === target) ?? null;
}

const NO_POLICY: OpsPolicyReading = { status: "none", schedule: null, errors: [] };

function readingOf(meta: Pick<DocMeta, "acceptedAt">, parsed: ReturnType<typeof parseOpsSchedule>): OpsPolicyReading {
  if (!meta.acceptedAt) return { status: "unaccepted", schedule: parsed?.schedule ?? null, errors: parsed?.errors ?? [] };
  if (!parsed) return { status: "no-schedule", schedule: null, errors: [] };
  return { status: "accepted", schedule: parsed.schedule, errors: parsed.errors };
}

/**
 * The places a product serves people from (AFK-2876): its `serves:` lines,
 * read only while the policy is accepted, as every line of its block is.
 * The one decider Releases' mark and the product manager's clause on goals
 * in use (AFK-2880) both read.
 */
export function servingPlaces(policy: OpsPolicyReading | null): string[] {
  return policy?.status === "accepted" ? (policy.schedule?.serves ?? []) : [];
}

/**
 * Every product's Ops policy reading, as `readOpsPolicy` reads one, by
 * product, from one read across products (AFK-2129): what Releases at a
 * client takes in place of two reads a product. The store keeps each
 * policy's parse until its body changes, so a look reads the policies'
 * metadata and nothing of their text.
 */
export async function readOpsPolicies(): Promise<Record<string, OpsPolicyReading>> {
  const readings = await opsPolicyReadings(parseOpsSchedule);
  return Object.fromEntries(Object.entries(readings).map(([productId, r]) => [productId, readingOf(r.meta, r.parsed)]));
}

/** One product's reading from `readOpsPolicies`. */
export async function opsPolicyAcross(productId: string): Promise<OpsPolicyReading> {
  return (await readOpsPolicies())[productId] ?? NO_POLICY;
}

/**
 * Every product's serving places, from `readOpsPolicies`' one read: what the
 * operations pass's schedule judges by (AFK-2878).
 */
export async function readServingPlaces(): Promise<Record<string, string[]>> {
  const readings = await readOpsPolicies();
  return Object.fromEntries(Object.entries(readings).map(([id, reading]) => [id, servingPlaces(reading)]));
}

/** One product's serving places, as `readServingPlaces` reads them all: what `record_operations_pass` stamps. */
export async function servingPlacesOf(productId: string): Promise<string[]> {
  return servingPlaces(await opsPolicyAcross(productId));
}

/* ---------- the release train ---------- */

export interface TrainCandidate {
  build: string;
  /** Where it was read: stg's `/health` (AFK-1868: no sitting signs a build off any more). */
  source: "stg";
  /** When its soak started: when this sweep first saw it on stg. */
  since: string;
}

export interface TrainState {
  policy: OpsPolicyStatus;
  candidate: TrainCandidate | null;
  soakMs: number | null;
  soakedAt: string | null;
  soaked: boolean;
  windows: string[];
  windowOpen: boolean;
  prodHealth: string | null;
  /** What prod's `/health` reports — null with no `prod_health`, or none answering. */
  prodCommit: string | null;
  /** Whether prod already runs the candidate or a descendant — null where that cannot be told. */
  prodCarries: boolean | null;
  /** Whether a train wake already went out for this candidate. */
  woken: boolean;
  /**
   * Where the production step names the journey gates (AFK-1867): what holds
   * the candidate there, or null once both are met. Absent on a product
   * whose steps name neither.
   */
  journeys?: string | null;
  due: boolean;
  /** One sentence: why it is due, or the first thing that holds it. */
  why: string;
}

/**
 * The train's reading at `now`. The candidate is what stg's own `/health`
 * reports, its soak counted from when it was first seen there; a held
 * sitting signs nothing off since AFK-1868. Due once per candidate, and
 * never for one prod already carries.
 *
 * Where a chain's step names the journey gates (AFK-1867), it is due only
 * once both gates are met for the candidate; `journeys` says what holds it.
 */
export async function readReleaseTrain(
  product: Pick<Product, "id" | "repos">,
  now: Date,
  world: OpsWorld,
): Promise<TrainState> {
  const policy = await readOpsPolicy(product.id, world);
  const schedule = policy.schedule;
  const state: TrainState = {
    policy: policy.status,
    candidate: null,
    soakMs: schedule?.soakMs ?? null,
    soakedAt: null,
    soaked: false,
    windows: schedule?.windows.map((w) => w.text) ?? [],
    windowOpen: schedule ? promotionWindowOpen(schedule, now) : false,
    prodHealth: schedule?.prodHealth ?? null,
    prodCommit: null,
    prodCarries: null,
    woken: false,
    due: false,
    why: "",
  };
  if (!schedule) {
    state.why =
      policy.status === "none"
        ? "This product has no Ops policy."
        : "The Ops policy has no ops-schedule block, so the train has no soak or window to read.";
    return state;
  }

  const hold = (await world.journeyHold?.(product.id)) ?? null;
  if (schedule.stgHealth) {
    const commit = await world.readHealthCommit(schedule.stgHealth);
    if (commit) {
      state.candidate = { build: commit, source: "stg", since: await world.noteStgCommit(product.id, commit, now.toISOString()) };
    }
  }

  const checkouts = product.repos.filter((r) => r.cloned).map((r) => r.localPath);
  if (state.candidate) {
    if (schedule.soakMs !== null) {
      const soakedAt = Date.parse(state.candidate.since) + schedule.soakMs;
      state.soakedAt = new Date(soakedAt).toISOString();
      state.soaked = now.getTime() >= soakedAt;
    }
    state.woken = await world.opsWokenFor(product.id, "train", state.candidate.build);
    if (hold) state.journeys = await hold(state.candidate.build);
    if (schedule.prodHealth) {
      state.prodCommit = await world.readHealthCommit(schedule.prodHealth);
      if (state.prodCommit) {
        state.prodCarries = await world.carriesCommit(state.prodCommit, state.candidate.build, checkouts);
      }
    }
  }

  const c = state.candidate;
  if (policy.status !== "accepted") state.why = "The Ops policy is not accepted, so nothing in it is acted on.";
  else if (!c && hold)
    state.why = schedule.stgHealth
      ? "Production waits on journeys, so the candidate is stg's commit, and stg_health reports none."
      : "Production waits on journeys, so the candidate is stg's commit, and the policy names no stg_health to read it from.";
  else if (!c)
    state.why = schedule.stgHealth
      ? "The candidate is stg's commit, and stg_health reports none."
      : "The candidate is stg's commit, and the policy names no stg_health to read it from.";
  else if (state.prodCarries) state.why = `Prod already runs ${c.build.slice(0, 7)} or a descendant.`;
  else if (state.journeys) state.why = `${c.build.slice(0, 7)} waits on its journey gates: ${state.journeys}.`;
  else if (schedule.soakMs === null) state.why = "The policy sets no soak.";
  else if (!state.soaked) state.why = `${c.build.slice(0, 7)} soaks until ${state.soakedAt}.`;
  else if (schedule.windows.length === 0) state.why = "The policy sets no promotion window.";
  else if (!state.windowOpen) state.why = "The promotion window is closed.";
  else {
    // Ready. A session the wake started reads this too, so a candidate
    // already woken for still says it is ready, and only `due` is false.
    state.due = !state.woken;
    state.why = `${c.build.slice(0, 7)} has soaked since ${c.since} (from ${c.source}), and the promotion window is open.${
      state.woken ? " A train wake has gone out for it, so the sweep will not wake you for it again." : ""
    }`;
  }
  return state;
}

/* ---------- the expiry register ---------- */

/** Another product's entry with this one's `expiresAt` day, on the same client: likely one thing filed twice. */
export interface ExpiryPair {
  id: number;
  productId: string;
  productName: string;
}

export interface ExpiryEntry extends ExpiryRow {
  /** Null while the date is owed: such an entry never wakes the sweep. */
  dateOwed: boolean;
  /** The lead time in force: the row's own, else the policy's `expiry_lead`. */
  leadDaysInForce: number | null;
  /** When the sweep wakes for this expiry — null with no expiry or no lead time. */
  wakeFrom: string | null;
  lapsed: boolean;
  /** Whether an expiry wake already went out for this row at this `expiresAt`. */
  woken: boolean;
  due: boolean;
  /**
   * Entries on the client's other products lapsing the same day (AFK-1139):
   * keep this one only where this product's work renews the thing.
   */
  pairedWith: ExpiryPair[];
}

/**
 * The lead time an expiry on a product afk doesn't manage wakes its ops
 * manager by (AFK-2659): its Working agreement has no `expiry_lead`, and a
 * connection's renewal is the team's admin's act, filed in their tracker
 * while the key still works.
 */
export const UNMANAGED_EXPIRY_LEAD_DAYS = 14;

/** The lead time an unmanaged product's register reads, in `readExpiries`' shape. */
export const UNMANAGED_EXPIRY_SCHEDULE: Pick<OpsSchedule, "expiryLeadDays"> = { expiryLeadDays: UNMANAGED_EXPIRY_LEAD_DAYS };

/** The subject an expiry wake is stamped with: once per row per `expiresAt`, so a renewal re-arms it. */
export function expirySubject(row: Pick<ExpiryRow, "id" | "expiresAt">): string {
  return `${row.id}@${row.expiresAt}`;
}

const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);

/**
 * The ops manager's register: its own product's rows only (the plan's
 * one owner per expiry), each with whether its expiry is due a wake and any
 * entry on the client's other products that lapses the same day.
 */
export async function readExpiries(
  productId: string,
  schedule: Pick<OpsSchedule, "expiryLeadDays"> | null,
  now: Date,
  world: Pick<OpsWorld, "listExpiries" | "listProducts" | "opsWokenAmong">,
): Promise<ExpiryEntry[]> {
  const mine = await world.listExpiries(productId);
  const dated = mine.filter((e) => e.expiresAt);
  const [pairs, wokenFor] = dated.length
    ? await Promise.all([pairsFor(productId, world), world.opsWokenAmong(productId, "expiry", dated.map(expirySubject))])
    : [new Map<string, ExpiryPair[]>(), new Set<string>()];
  return mine.map((l) => {
    const lead = l.leadDays ?? schedule?.expiryLeadDays ?? null;
    const expires = l.expiresAt ? Date.parse(l.expiresAt) : NaN;
    const wakeFrom = lead !== null && !Number.isNaN(expires) ? new Date(expires - lead * 86_400_000) : null;
    const woken = l.expiresAt ? wokenFor.has(expirySubject(l)) : false;
    return {
      ...l,
      dateOwed: l.expiresAt === null,
      leadDaysInForce: lead,
      wakeFrom: wakeFrom?.toISOString() ?? null,
      lapsed: !Number.isNaN(expires) && now.getTime() >= expires,
      woken,
      due: wakeFrom !== null && now >= wakeFrom && !woken,
      pairedWith: l.expiresAt ? (pairs.get(day(l.expiresAt)) ?? []) : [],
    };
  });
}

/** The client's other products' dated entries, by the day they lapse. */
async function pairsFor(
  productId: string,
  world: Pick<OpsWorld, "listExpiries" | "listProducts">,
): Promise<Map<string, ExpiryPair[]>> {
  const products = await world.listProducts();
  const clientId = products.find((p) => p.id === productId)?.clientId;
  const siblings = new Map(products.filter((p) => p.id !== productId && p.clientId === clientId).map((p) => [p.id, p.name]));
  const byDay = new Map<string, ExpiryPair[]>();
  if (siblings.size === 0) return byDay;
  for (const e of await world.listExpiries()) {
    const name = siblings.get(e.productId);
    if (name === undefined || !e.expiresAt) continue;
    const d = day(e.expiresAt);
    byDay.set(d, [...(byDay.get(d) ?? []), { id: e.id, productId: e.productId, productName: name }]);
  }
  return byDay;
}

/* ---------- the restore rehearsal ---------- */

/** How soon a due rehearsal wakes again after one that did not pass — daily, or the cadence where that is shorter. */
export const REHEARSAL_RETRY_MS = 24 * 60 * 60 * 1000;

export interface RehearsalState {
  cadenceMs: number | null;
  lastPassed: Rehearsal | null;
  last: Rehearsal | null;
  /** When a rehearsal is next owed — now where none has ever passed. */
  owedAt: string | null;
  lastWokenAt: string | null;
  due: boolean;
}

/**
 * Due when no rehearsal has passed within the cadence, and no rehearsal
 * wake went out within the retry: a failed or missing rehearsal stays due
 * and is woken again daily, not every tick.
 */
export async function readRehearsal(
  productId: string,
  policy: OpsPolicyReading,
  now: Date,
  world: Pick<OpsWorld, "lastRehearsal" | "lastPassedRehearsal" | "lastOpsWake">,
): Promise<RehearsalState> {
  const cadenceMs = policy.schedule?.rehearsalMs ?? null;
  const lastPassed = await world.lastPassedRehearsal(productId);
  const last = await world.lastRehearsal(productId);
  const lastWokenAt = (await world.lastOpsWake(productId, "rehearsal"))?.wokenAt ?? null;
  const owedAt =
    cadenceMs === null ? null : lastPassed ? new Date(Date.parse(lastPassed.recordedAt) + cadenceMs) : now;
  const retry = cadenceMs === null ? REHEARSAL_RETRY_MS : Math.min(REHEARSAL_RETRY_MS, cadenceMs);
  const due =
    policy.status === "accepted" &&
    owedAt !== null &&
    now >= owedAt &&
    (lastWokenAt === null || now.getTime() - Date.parse(lastWokenAt) >= retry);
  return { cadenceMs, lastPassed, last, owedAt: owedAt?.toISOString() ?? null, lastWokenAt, due };
}
