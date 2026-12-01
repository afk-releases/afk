import { boardFormat } from "./board-calendar";
import { type AmendedDocument } from "./domain/amendments";
import { APPROVER_GROUPS, ROLE_OR_GROUP_LABEL, type ApproverGroup, type AuditDecision, type AuditKind, type GateState } from "./domain/delivery-chains";
import { type Actor, type RoleScope } from "./domain/jobs";
import { addresseesOf } from "./owners";
import { macPerson } from "./people";
import { PROVIDER_ONLY_KEY, groupsAt, isAdminAt, loadRoleWorld, providerName, roleAt, scopeKey, type HeldRole, type RoleSource, type RoleWorld } from "./roles";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, REPO_GUARDS_CARD } from "./transcript";
import { groupOfCard, isProductionStep, isProofSessionItem } from "./card-groups";
import { guardsLine } from "./stored-card";
import { log } from "./log";
import { settingsHref, type Scope } from "./scope";
import { emptyGroupRefusal, namesList } from "./refusal-words";
import type { Gate } from "./approvals-types";
export type { Gate } from "./approvals-types";

/**
 * Approvals that name who may give them (AFK-1041, P6 of the multi-user
 * plan, ADR 0079).
 *
 * Each gate names its **approver group** at a scope:
 *
 * - a delivery card (a delivery the Ops policy reserves to people, or a
 *   delivery target declared, changed or removed), a declared tool's card on
 *   prd, and Install now are **Production approvers'**;
 * - an Ops policy or Security standard change's Accept is **Policy
 *   approvers'**;
 * - a held setting (lowering an approvals-needed number, roles from the
 *   provider only) is **Guardrail approvers'**, and never its asker's.
 *
 * Who may press is checked when they press, from a fresh read of who holds
 * what, and a refusal says who may. A gate goes ahead once **approvals
 * needed** different people in its group have approved: a number per group,
 * set at All clients, a client or a product, where the narrowest wins, 1
 * where nothing sets it. One Decline settles a gate, whatever approvals it
 * already had. Every vote is a row of `audit_decisions`, carrying the role
 * the person held and where it came from, as they stood then, and the
 * signed policy it was judged against; the count is read back from those
 * rows, keeping only the people still in the group now.
 *
 * On a Mac its one person holds every group and every number is 1, so
 * nothing a Mac does changes.
 */

/* ---------------------------------------------------------------------------
 * Which group a card is.
 * ------------------------------------------------------------------------- */

export { groupOfCard, isProductionStep };

/* ---------------------------------------------------------------------------
 * Approvals needed.
 * ------------------------------------------------------------------------- */

export { PROVIDER_ONLY_KEY };

/** The settings key one scope's number for one group is kept under. */
export function neededKey(scope: RoleScope, group: ApproverGroup): string {
  return `approvals-needed/${scopeKey(scope)}/${group}`;
}

/** The scopes a number is looked for at, narrowest first. */
function chainOf(scope: RoleScope, productClient: Map<string, string>): RoleScope[] {
  if (scope.kind === "all") return [scope];
  if (scope.kind === "client") return [scope, { kind: "all" }];
  const client = productClient.get(scope.id);
  return [scope, ...(client ? [{ kind: "client" as const, id: client }] : []), { kind: "all" }];
}

export interface NeededAt {
  needed: number;
  /** Where it's set: the scope that set it, or null for the default of 1. */
  from: RoleScope | null;
}

/** How many different approvers a group needs at a scope, and where that is set. Always 1 on a Mac. */
export async function neededAt(scope: RoleScope, group: ApproverGroup, world?: RoleWorld): Promise<NeededAt> {
  return (await neededAts([{ scope, group }], world ?? (await loadRoleWorld())))[0];
}

/** What each of several groups needs at its scope, from one read of the settings. */
async function neededAts(asks: readonly { scope: RoleScope; group: ApproverGroup }[], w: RoleWorld): Promise<NeededAt[]> {
  if (!w.hub) return asks.map(() => ({ needed: 1, from: null }));
  const chains = asks.map((a) => chainOf(a.scope, w.productClient));
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/people")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/settings")) };
  const values = await db.getSettings([...new Set(asks.flatMap((a, i) => chains[i].map((s) => neededKey(s, a.group))))]);
  return asks.map((a, i) => {
    for (const s of chains[i]) {
      const n = Number.parseInt(values[neededKey(s, a.group)] ?? "", 10);
      if (Number.isFinite(n) && n >= 1) return { needed: n, from: s };
    }
    return { needed: 1, from: null };
  });
}

/** One group's row on the Approvals needed card. */
export interface NeededRow {
  group: ApproverGroup;
  needed: number;
  /** Set at exactly this scope. */
  setHere: boolean;
  /** What it would be without this scope's own: the level above's, or 1. */
  above: number;
  /** Where that level above's number is set, by name; null for the default of 1. */
  aboveLabel: string | null;
  /** Where the number in force is set, by name: "this product", a client's name, "All clients", or null for the default. */
  fromLabel: string | null;
  /** How many people hold the group here now. */
  holders: number;
}

/** The Approvals needed card at a scope. */
export async function neededCard(scope: RoleScope, label: (s: RoleScope) => string, world?: RoleWorld): Promise<NeededRow[]> {
  const w = world ?? (await loadRoleWorld());
  const rows: NeededRow[] = [];
  for (const group of APPROVER_GROUPS) {
    const here = await neededAt(scope, group, w);
    const setHere = !!here.from && scopeKey(here.from) === scopeKey(scope);
    let above = here.needed;
    let aboveLabel: string | null = null;
    if (setHere) {
      const chain = chainOf(scope, w.productClient).slice(1);
      const up = chain.length ? await neededAt(chain[0], group, w) : { needed: 1, from: null };
      above = up.needed;
      aboveLabel = up.from ? label(up.from) : null;
    }
    rows.push({
      group,
      needed: here.needed,
      setHere,
      above,
      aboveLabel,
      fromLabel: here.from ? label(here.from) : null,
      holders: addresseesOf({ kind: "group", group, scope }, w).length,
    });
  }
  return rows;
}

/* ---------------------------------------------------------------------------
 * As what: the role a person acted as, and where it came from.
 * ------------------------------------------------------------------------- */

/** Where a role came from, in words, as Audit and a card's record line read it. */
export function sourceText(source: RoleSource, provider = providerName()): string {
  switch (source.kind) {
    case "chart":
      return "the hub's chart";
    case "mac":
      return "this Mac";
    case "provider":
      return `${provider} group ${source.group}`;
    case "grant":
      return `added by ${source.by?.name ?? "someone in afk"}, ${boardFormat(source.at, "d MMM")}`;
    case "fixture":
      return "afk, on this fixture board";
  }
}

export interface AsWhat {
  asRole: string;
  asSource: string;
}

function asOfHeld(h: HeldRole): AsWhat {
  return { asRole: ROLE_OR_GROUP_LABEL[h.role], asSource: sourceText(h.source) };
}

/** What a person acts as in a group at a scope; null where they aren't in it. */
export function asApprover(world: RoleWorld, personId: string, group: ApproverGroup, scope: RoleScope): AsWhat | null {
  const held = groupsAt(world, personId, scope).find((h) => h.role === group);
  return held ? asOfHeld(held) : null;
}

/** What a person acts as by their role at a scope (Admin, Member, Viewer); a plain "Signed in" where they hold none. */
export function asRoleAt(world: RoleWorld, personId: string, scope: RoleScope): AsWhat {
  const held = roleAt(world, personId, scope);
  return held ? asOfHeld(held) : { asRole: "No role", asSource: "signed in" };
}

/* ---------------------------------------------------------------------------
 * Gates.
 * ------------------------------------------------------------------------- */

/** A person, where they're a machine or a Mac's request that named nobody. */
async function personOrMac(person: Actor | null, world: RoleWorld): Promise<Actor | null> {
  if (person) return person;
  return world.hub ? null : await macPerson();
}

/** The names of everyone in a group at a scope, for a card and a refusal. */
export function groupNames(world: RoleWorld, group: ApproverGroup, scope: RoleScope, names: Map<string, string>): string[] {
  return addresseesOf({ kind: "group", group, scope }, world).map((id) => names.get(id) ?? "someone");
}

async function nameMap(): Promise<Map<string, string>> {
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/people")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  return new Map((await db.listPeople()).map((p) => [p.id, p.name]));
}

export { namesList };

/** The scope's name, as a refusal says it. */
export async function scopeLabel(scope: RoleScope): Promise<string> {
  if (scope.kind === "all") return "All clients";
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  if (scope.kind === "client") return (await db.getClient(scope.id))?.name ?? "this client";
  return (await db.getProduct(scope.id))?.name ?? "this product";
}

/** A refusal: its words, and where an empty group is filled, for a card that can link it (AFK-3935). */
interface Refusal {
  reason: string;
  people?: string;
}

/** People's place in Settings at a scope, as a refusal links it. */
async function peopleAt(scope: RoleScope): Promise<string> {
  if (scope.kind === "all") return settingsHref({ kind: "all" }, "all", "people");
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  const slug = scope.kind === "client" ? (await db.getClient(scope.id))?.slug : (await db.getProduct(scope.id))?.slug;
  if (!slug) return settingsHref({ kind: "all" }, "all", "people");
  const at: Scope = scope.kind === "client" ? { kind: "client", id: scope.id, slug, name: "" } : { kind: "product", id: scope.id, slug, name: "", clientId: "", clientName: "" };
  return settingsHref(at, scope.kind, "people");
}

/** Who may answer a group's gate, as a refusal says it to `reader`, who pressed. */
async function refusalOf(group: ApproverGroup, scope: RoleScope, w: RoleWorld, notBy: string | null, reader: string | null): Promise<Refusal> {
  const names = await nameMap();
  const members = addresseesOf({ kind: "group", group, scope }, w);
  const ids = members.filter((id) => id !== notBy);
  const where = await scopeLabel(scope);
  const one = ROLE_OR_GROUP_LABEL[group];
  if (ids.length) return { reason: `Only ${one}s at ${where} can answer it: ${namesList(ids.map((id) => names.get(id) ?? "someone").sort((a, b) => a.localeCompare(b)))}.` };
  // Nobody else may: say who can make somebody one, and where.
  const readerIsAdmin = !!reader && isAdminAt(w, reader, scope);
  const admins = readerIsAdmin
    ? []
    : [
        ...[...names].filter(([id]) => isAdminAt(w, id, scope)).map(([, name]) => name).sort((a, b) => a.localeCompare(b)),
        ...w.chartPending.map((a) => a.label),
      ];
  // The only one may be whoever asked, who may not answer it.
  const asker = members.length ? (reader === notBy ? "you" : (names.get(notBy!) ?? "Whoever asked")) : null;
  return { reason: emptyGroupRefusal({ label: one, where, readerIsAdmin, admins, asker }), people: await peopleAt(scope) };
}

/** The approvals that still count on a gate: each different person once, while they're still in its group. */
function counting(votes: AuditDecision[], world: RoleWorld, group: ApproverGroup, scope: RoleScope): AuditDecision[] {
  const seen = new Set<string>();
  const out: AuditDecision[] = [];
  for (const v of votes) {
    if (v.verdict !== "approve") continue;
    const id = v.person?.id ?? `name:${v.personName}`;
    if (seen.has(id)) continue;
    // A person who has left the group since no longer counts (ADR 0079).
    if (v.person && !stillCounts(v.person.id, world, group, scope)) continue;
    seen.add(id);
    out.push(v);
  }
  return out;
}

/**
 * Whether a voter is still in the gate's group, or is Proof session on a
 * Production gate while the board still gives it its reach: only a gate
 * cardVote admitted it to records such a vote (AFK-11839).
 */
function stillCounts(personId: string, world: RoleWorld, group: ApproverGroup, scope: RoleScope): boolean {
  if (group === "production" && personId === world.fixture?.personId) return true;
  return groupsAt(world, personId, scope).some((h) => h.role === group);
}

export async function gateState(key: string, group: ApproverGroup, scope: RoleScope, world?: RoleWorld): Promise<GateState> {
  return (await gateStates([{ key, group, scope }], world)).get(key)!;
}

/**
 * Several gates' states at once (AFK-2127): every gate's votes in one
 * statement, the people once, and what each group needs at its scope in one more,
 * so a list of cards costs the same however many gates it holds.
 */
export async function gateStates(
  gates: readonly { key: string; group: ApproverGroup; scope: RoleScope }[],
  world?: RoleWorld,
): Promise<Map<string, GateState>> {
  const out = new Map<string, GateState>();
  if (!gates.length) return out;
  const w = world ?? (await loadRoleWorld());
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  const [votes, needed, names] = await Promise.all([
    db.gatesVotes(gates.map((g) => g.key)),
    neededAts(gates, w),
    nameMap(),
  ]);
  gates.forEach((g, i) => {
    out.set(g.key, {
      group: g.group,
      needed: needed[i].needed,
      approvals: counting(votes.get(g.key) ?? [], w, g.group, g.scope).map((v) => ({ person: v.person, name: v.personName, at: v.at, asRole: v.asRole, asSource: v.asSource })),
      approvers: addresseesOf({ kind: "group", group: g.group, scope: g.scope }, w).map((id) => ({ id, name: names.get(id) ?? "someone" })),
    });
  });
  return out;
}

export type { GateState };

/** How a vote came out. */
export type GateVerdict =
  | { kind: "refused"; reason: string; people?: string }
  | { kind: "declined"; by: Actor | null }
  | { kind: "waiting"; state: GateState }
  | { kind: "go"; state: GateState };

/** The ids a scope sits in, for an audit row. */
async function scopeIds(scope: RoleScope): Promise<{ clientId: string | null; productId: string | null }> {
  if (scope.kind === "all") return { clientId: null, productId: null };
  if (scope.kind === "client") return { clientId: scope.id, productId: null };
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  return { clientId: (await db.getProduct(scope.id))?.clientId ?? null, productId: scope.id };
}

/**
 * The signed policy a gate at a product is judged against, and when its text
 * was accepted: its Ops policy, or the document the gate names, as an
 * amendment names the one it edits (AFK-3019).
 */
async function policyAt(scope: RoleScope, document: AmendedDocument = "ops_manager"): Promise<{ policyDocId: string | null; policyAcceptedAt: string | null }> {
  if (scope.kind !== "product") return { policyDocId: null, policyAcceptedAt: null };
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  const meta = await db.signedDocFor(scope.id, document);
  return { policyDocId: meta?.id ?? null, policyAcceptedAt: meta?.acceptedAt ?? null };
}

/** Who a vote on a gate is recorded as, or why they may not vote on it. */
async function voterOn(gate: Gate, person: Actor | null, world: RoleWorld): Promise<{ who: Actor; as: AsWhat } | Refusal> {
  const who = await personOrMac(person, world);
  if (!who) return { reason: "Sign in to answer it." };
  if (gate.notBy && who.id === gate.notBy) {
    const refusal = await refusalOf(gate.group, gate.scope, world, gate.notBy, who.id);
    return { ...refusal, reason: `You asked for this, so it waits for another ${ROLE_OR_GROUP_LABEL[gate.group]}. ${refusal.reason}` };
  }
  // Proof session on the one gate cardVote admitted it to (AFK-11839): a Production approver there alone, and named with the steps that pressed.
  if (gate.fixture && who.id === world.fixture?.personId) {
    return { who, as: { asRole: ROLE_OR_GROUP_LABEL[gate.group], asSource: `${sourceText({ kind: "fixture" })}, by ${gate.fixture.pressedBy}'s steps` } };
  }
  const as = asApprover(world, who.id, gate.group, gate.scope);
  if (!as) return refusalOf(gate.group, gate.scope, world, gate.notBy ?? null, who.id);
  return { who, as };
}

/**
 * Why this person may not vote on the gate, or null where they may: what
 * `voteOnGate` would refuse, read without recording anything, for an act
 * that votes only once something else it waits on has won (AFK-3502).
 */
export async function voteRefusal(gate: Gate, person: Actor | null): Promise<string | null> {
  const voter = await voterOn(gate, person, await loadRoleWorld());
  return "reason" in voter ? voter.reason : null;
}

/**
 * A vote on a gate (ADR 0079): refused where the person isn't in its group
 * now, or is the one person who may not; a Decline settles it; an Approve
 * is recorded once per person, and the gate goes ahead once enough
 * different people in its group have approved.
 */
export async function voteOnGate(
  gate: Gate,
  person: Actor | null,
  verdict: "approve" | "decline",
  opts: { kind?: AuditKind; note?: string | null } = {},
): Promise<GateVerdict> {
  const world = await loadRoleWorld();
  const voter = await voterOn(gate, person, world);
  if ("reason" in voter) return { kind: "refused", reason: voter.reason, ...(voter.people ? { people: voter.people } : {}) };
  const { who, as } = voter;
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  const votes = await db.gateVotes(gate.key);
  const already = verdict === "approve" && votes.some((v) => v.verdict === "approve" && v.person?.id === who.id);
  if (!already) {
    const { needed } = await neededAt(gate.scope, gate.group, world);
    const before = counting(votes, world, gate.group, gate.scope).length;
    const nth = needed > 1 && verdict === "approve" ? `, ${ordinal(before + 1)} of ${needed}` : "";
    await db.recordDecision({
      person: who,
      ...as,
      kind: opts.kind ?? "approval",
      verdict,
      what: `${verdict === "approve" ? "Approved" : "Declined"} ${gate.what}${nth}${opts.note ? `: "${opts.note}"` : ""}`,
      on: gate.on,
      ...(await scopeIds(gate.scope)),
      gate: gate.key,
      group: gate.group,
      ...(await policyAt(gate.scope, gate.policy)),
    });
  }
  if (verdict === "decline") return { kind: "declined", by: who };
  const state = await gateState(gate.key, gate.group, gate.scope, world);
  return state.approvals.length >= state.needed ? { kind: "go", state } : { kind: "waiting", state };
}

function ordinal(n: number): string {
  return ["the first", "the second", "the third", "the fourth", "the fifth"][n - 1] ?? `number ${n}`;
}

/** "1 of 2 approved · Sam Okafor", as a card and a 202 say it. */
export function countLine(state: GateState): string {
  const names = state.approvals.map((a) => a.name);
  return `${state.approvals.length} of ${state.needed} approved${names.length ? ` · ${namesList(names)}` : ""}`;
}

/* ---------------------------------------------------------------------------
 * Plain decisions: an answer, a role grant, a setting.
 * ------------------------------------------------------------------------- */

/**
 * Record a decision that isn't a gate's vote (AFK-1041): an answer, a role
 * granted, a setting changed, an acceptance. `as` is what the person acted
 * as; where it's left out, their role at the scope. A record that fails to
 * write is logged and never fails the act it records.
 */
export async function recordDecision(args: DecisionArgs): Promise<void> {
  try {
    await recordDecisionOrThrow(args);
  } catch (e) {
    log.error("approvals", `could not record the decision "${args.what}"`, e);
  }
}

interface DecisionArgs {
  person: Actor | null;
  kind: AuditKind;
  what: string;
  scope: RoleScope;
  on?: string | null;
  as?: AsWhat;
  world?: RoleWorld;
}

/**
 * `recordDecision` for an act that stands only once it is recorded, as an
 * export of the record is (AFK-3776): a write that fails throws, and a
 * decision with nobody to make it is refused, rather than either being
 * logged and passed over. Returns what was recorded.
 */
export async function recordDecisionOrThrow(args: DecisionArgs): Promise<AuditDecision> {
  const world = args.world ?? (await loadRoleWorld());
  const who = await personOrMac(args.person, world);
  if (!who) throw new Error(`nobody to record "${args.what}" as`);
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  return db.recordDecision({
    person: who,
    ...(args.as ?? asRoleAt(world, who.id, args.scope)),
    kind: args.kind,
    verdict: null,
    what: args.what,
    on: args.on ?? null,
    ...(await scopeIds(args.scope)),
    gate: null,
    group: null,
    ...(await policyAt(args.scope)),
  });
}

/** What answering a session's question is recorded as: its owner's, or a steerer's while it's unowned. */
export function asAnswerer(world: RoleWorld, person: Actor, owner: Actor | null, ref: string | null, scope: RoleScope): AsWhat {
  if (owner && owner.id === person.id) return { asRole: `Owner of ${ref ?? "the work"}`, asSource: "its owner" };
  const role = asRoleAt(world, person.id, scope);
  return owner ? role : { asRole: role.asRole, asSource: `${role.asSource} · took it unowned` };
}

/* ---------------------------------------------------------------------------
 * Cards: stored, live and on a slide.
 * ------------------------------------------------------------------------- */

/**
 * A press a gate holds back (AFK-1041): refused (403, saying who may), or
 * waiting for more approvals (202, with the count). Thrown by the answer
 * paths so every route that reaches them says the same.
 */
export class GateHeld extends Error {
  /** Read by `isGateHeld`, since a route and the module that throws may hold different copies of this class. */
  readonly gateHeld = true;
  constructor(
    readonly status: 403 | 202,
    message: string,
    readonly state: GateState | null = null,
  ) {
    super(message);
  }
}

/** Whether an error is a gate holding a press back, whichever copy of the module threw it. */
export function isGateHeld(e: unknown): e is GateHeld {
  return e instanceof Error && (e as Partial<GateHeld>).gateHeld === true;
}

/** What approving a card approves, after "Approved": "delivering acme-shop 4f2a91c to prd". */
export function cardWhat(tool: string, proposal: unknown, productName: string): string {
  const p = (proposal ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  if (tool === REPO_GUARDS_CARD) return `loosening ${productName}'s ${str(p.repo)}: ${guardsLine(p.changes)}`;
  if (tool === DELIVERY_TOOL) {
    if (p.kind === "delivery") return `delivering ${productName} ${str(p.version).slice(0, 12)} to ${str(p.target)}`.replace(/\s+/g, " ");
    if (p.kind === "remote") return `${str(p.action) === "remove" ? "clearing" : "setting"} ${productName}'s ${str(p.repo)} remote${p.proposed ? ` to ${str(p.proposed)}` : ""}`;
    if (p.kind === "release-branch") return `${str(p.action) === "remove" ? "clearing" : "setting"} ${productName}'s ${str(p.repo)} release branch${p.proposed ? ` to ${str(p.proposed)}` : ""}`;
    if (p.kind === "pull-requests") return `setting ${productName}'s ${str(p.repo)} to land ${str(p.action) === "remove" ? "straight onto main" : "through pull requests"}`;
    if (p.kind === "push-branch") return `${str(p.action) === "remove" ? "clearing" : "setting"} ${productName}'s ${str(p.repo)} push branch${p.proposed ? ` to ${str(p.proposed)}` : ""}`;
    if (p.kind === "places") return `setting the places of ${productName}'s ${(Array.isArray(p.places) ? (p.places as Record<string, unknown>[]) : []).map((c) => str(c.name)).join(", ")}`;
    if (p.kind === "targets") return `changing ${productName}'s delivery targets ${(Array.isArray(p.targets) ? (p.targets as Record<string, unknown>[]) : []).map((c) => str(c.name)).join(", ")}`;
    if (p.kind === "chains") return `changing ${productName}'s delivery chains ${(Array.isArray(p.chains) ? (p.chains as Record<string, unknown>[]) : []).map((c) => str(c.name)).join(", ")}`;
    if (p.kind === "chain") return `${str(p.action) === "remove" ? "removing" : str(p.action) === "change" ? "changing" : "declaring"} ${productName}'s delivery chain ${str(p.name)}`;
    return `${str(p.action) === "remove" ? "removing" : str(p.action) === "change" ? "changing" : "declaring"} ${productName}'s delivery target ${str(p.name)}`;
  }
  if (tool === DECLARED_TOOL_CARD) {
    if (p.kind === "call") return `calling ${productName}'s ${str(p.tool)} on ${str(p.step)}`;
    return `${str(p.action) === "remove" ? "removing" : str(p.action) === "change" ? "changing" : "declaring"} ${productName}'s tool ${str(p.name)}`;
  }
  if (tool === OPS_POLICY_TOOL) return `${productName}'s ${str(p.document) || "Ops policy"} change`;
  return `a card on ${productName}`;
}

/** A card's vote on its gate, where it has one: null for a card anyone who steers answers. */
export async function cardVote(args: {
  key: string;
  tool: string;
  proposal: unknown;
  productId: string | null;
  on: string | null;
  person: Actor | null;
  approve: boolean;
  note?: string | null;
  /** Where Proof session presses (AFK-9601): the ref of the session whose steps pressed, as the proxy handed it on. */
  pressedBy?: string | null;
}): Promise<GateVerdict | null> {
  const group = groupOfCard(args.tool, args.proposal);
  if (!group) return null;
  const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  const product = args.productId ? await db.getProduct(args.productId) : null;
  const scope: RoleScope = product ? { kind: "product", id: product.id } : { kind: "all" };
  const fixture = await fixtureGate(args);
  if (fixture === "refused") return { kind: "refused", reason: PROOF_SESSION_ITEM_REFUSAL };
  return await voteOnGate(
    { key: args.key, group, scope, what: cardWhat(args.tool, args.proposal, product?.name ?? "afk"), on: args.on, fixture },
    args.person,
    args.approve ? "approve" : "decline",
    { note: args.note ?? null },
  );
}

/**
 * Proof session votes on a fixture repo's Pull requests item alone
 * (AFK-11839), and on no other card, whatever group it holds: the gate's
 * `fixture` where it may, "refused" where it may not, and nothing for
 * anyone else.
 */
async function fixtureGate(args: { tool: string; proposal: unknown; productId: string | null; person: Actor | null; pressedBy?: string | null }): Promise<Gate["fixture"] | "refused"> {
  const world = await loadRoleWorld();
  if (!args.person || args.person.id !== world.fixture?.personId) return undefined;
  if (!args.pressedBy || !(await proofSessionMayVote(world, args.person.id, args))) return "refused";
  return { pressedBy: args.pressedBy };
}

/** Why Proof session may not answer a card (AFK-11839), as the routes and a vote say it. */
export const PROOF_SESSION_ITEM_REFUSAL = "Proof session answers one Delivery-tool item alone: a fixture product's Pull requests item for a repo on the GitHub owner of this board's afk App. Every other Delivery, permission, held setting and override stays a person's";

/**
 * Whether Proof session's press on this card counts as a Production
 * approver's (AFK-11839; trusts AFK-11853 and AFK-11856), read from the
 * stored item and the board's own records, never the request: the card is
 * `isProofSessionItem`'s kind; the board gives Proof session its reach
 * (`world.fixture`: a staging hub that names it and holds the fixture
 * seed's stamp) and this person is it; the product's client is among its
 * fixture clients; and the repo the item names, read from the product's
 * own record, has its remote on github.com under the account that owns
 * this board's afk App now, as GitHub's `GET /app` answers it signed as the
 * App (never the record's `owner`, which a transfer leaves naming the
 * account the App was made under), compared whole and case-blind as GitHub
 * logins are. On staging's board, the only one Proof session exists on, the
 * Security standard holds that App private to a fixture-only organization;
 * afk's fixture writer App is production's, so staging holds no record of
 * it. False anywhere else, a board with no App or no answer from GitHub included.
 */
export async function proofSessionMayVote(world: RoleWorld, personId: string, item: { tool: string; proposal: unknown; productId: string | null }): Promise<boolean> {
  const repo = fixtureItemRepo(world, personId, item);
  return !!repo && (await onAppOwner(repo.productId, repo.name));
}

/** The product and repo name of a fixture product's Pull requests item Proof session pressed, or null for any other press. */
function fixtureItemRepo(world: RoleWorld, personId: string, item: { tool: string; proposal: unknown; productId: string | null }): { productId: string; name: string } | null {
  if (world.fixture?.personId !== personId) return null;
  if (!isProofSessionItem(item.tool, item.proposal)) return null;
  if (!item.productId || !onFixtureClient(world, item.productId)) return null;
  const name = (item.proposal as { repo?: unknown }).repo;
  return typeof name === "string" && name ? { productId: item.productId, name } : null;
}

/** Whether the product's client is one Proof session reaches on this board. */
function onFixtureClient(world: RoleWorld, productId: string): boolean {
  const client = world.productClient.get(productId);
  return !!client && !!world.fixture?.clientIds.includes(client);
}

/** Whether the product's own record of the repo puts its remote on github.com under the account that owns this board's afk App now, as GitHub answers it, whole and case-blind; false on any failure to read either. */
async function onAppOwner(productId: string, name: string): Promise<boolean> {
  const [{ getProductRepo }, { githubRepoOf, readAppReady, appOwnerNow }] = await Promise.all([import("./store/bound/products"), import("./git-of-record")]);
  const owner = githubRepoOf((await getProductRepo(productId, name))?.remoteUrl ?? null)?.owner;
  if (!owner) return false;
  try {
    const app = await readAppReady();
    return !!app && owner.toLowerCase() === (await appOwnerNow(app)).toLowerCase();
  } catch {
    return false;
  }
}

/** Throw what a gate's verdict holds back; hand back nothing where it lets the answer go. */
export function heldBack(verdict: GateVerdict | null): void {
  if (!verdict) return;
  if (verdict.kind === "refused") throw new GateHeld(403, verdict.reason);
  if (verdict.kind === "waiting") throw new GateHeld(202, countLine(verdict.state), verdict.state);
}

/**
 * Record a person's answer to a session's question (AFK-1041): as its
 * owner, or as someone who steers there while it was unowned.
 */
export async function recordAnswer(sessionId: string, person: Actor | null, owner: Actor | null, question: string, picked: string[]): Promise<void> {
  try {
    const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
    const session = await db.getSession(sessionId);
    if (!session) return;
    const todo = session.altitude === "todo" ? await db.getTodo(session.attachId) : null;
    const { scopeOfSession } = await import("./scope-of");
    const scope = (await scopeOfSession(sessionId)) ?? { kind: "all" as const };
    const world = await loadRoleWorld();
    const who = await personOrMac(person, world);
    if (!who) return;
    const ref = todo?.ref ?? session.ref ?? null;
    const q = question.replace(/\s+/g, " ").trim();
    await recordDecision({
      person: who,
      kind: "answer",
      what: `Answered "${q.length > 160 ? `${q.slice(0, 159)}…` : q}": ${picked.join(", ")}`,
      scope,
      on: ref,
      as: asAnswerer(world, who, owner, ref, scope),
      world,
    });
  } catch (e) {
    log.error("approvals", "could not record an answer", e);
  }
}

/** Record a person's answer to a plain tool card (AFK-1041): allowed or denied, as whoever steers the session. */
export async function recordPermission(sessionId: string, person: Actor | null, tool: string, input: Record<string, unknown>, allow: boolean): Promise<void> {
  try {
    const db = { ...(await import("./store/bound/audit")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
    const session = await db.getSession(sessionId);
    if (!session) return;
    const todo = session.altitude === "todo" ? await db.getTodo(session.attachId) : null;
    const { scopeOfSession } = await import("./scope-of");
    const scope = (await scopeOfSession(sessionId)) ?? { kind: "all" as const };
    const command = typeof input.command === "string" ? input.command : null;
    const call = command ? `${tool}: ${command.length > 120 ? `${command.slice(0, 119)}…` : command}` : tool;
    await recordDecision({ person, kind: "permission", what: `${allow ? "Allowed" : "Denied"} ${call}`, scope, on: todo?.ref ?? session.ref ?? null });
  } catch (e) {
    log.error("approvals", "could not record a permission", e);
  }
}

/**
 * Why an Accepted approval card no longer stands, or null where it does
 * (AFK-1041): when its session spends it, the people who approved it are
 * read again, and fewer than its approvals needed still in the group void
 * it. A card answered before approvals were recorded has no votes, and
 * stands as answered.
 */
export async function approvalsLapsed(q: { id: string; productId: string | null; clientId?: string | null; card?: { tool: string; proposal: unknown } | null }): Promise<string | null> {
  const group = q.card ? groupOfCard(q.card.tool, q.card.proposal) : null;
  if (!group) return null;
  const db = { ...(await import("./store/bound/audit")) };
  const votes = await db.gateVotes(`card:${q.id}`);
  if (!votes.some((v) => v.verdict === "approve")) return null;
  const { questionScope } = await import("./scope-of");
  const state = await gateState(`card:${q.id}`, group, questionScope({ productId: q.productId, clientId: q.clientId ?? null }));
  if (state.approvals.length >= state.needed) return null;
  return `its approval no longer stands: ${state.approvals.length} of the ${state.needed} ${ROLE_OR_GROUP_LABEL[group]}s who approved it still are one. Ask again`;
}
