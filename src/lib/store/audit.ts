import { siemQueue } from "./siem";
import { randomUUID } from "node:crypto";
import { AUDIT_PAGE, type ApproverGroup, type AuditDecision, type HeldSetting, type HeldSettingWhat, type AuditKind } from "../domain/delivery-chains";
import type { Actor, RoleScope } from "../domain/jobs";
import { scopeColumns, scopeOf } from "./roles";
import type { PgDb } from "./connection";

export interface DecisionRow {
  id: string;
  at: string;
  person_id: string | null;
  person_name: string;
  as_role: string;
  as_source: string;
  kind: string;
  verdict: string | null;
  what: string;
  on_ref: string | null;
  client_id: string | null;
  product_id: string | null;
  gate: string | null;
  approver_group: string | null;
  policy_doc_id: string | null;
  policy_accepted_at: string | null;
}

export interface HeldRow {
  id: string;
  what: string;
  scope_kind: string;
  scope_id: string;
  approver_group: string | null;
  value: string;
  was: string;
  asked_at: string;
  asked_by_person_id: string | null;
  asked_by_person_name: string;
  settled_at: string | null;
  outcome: string | null;
  settled_by_person_id: string | null;
  settled_by_person_name: string | null;
  note: string | null;
}

/** A decision as `recordDecision` takes it: everything but its id and time. */
export type NewDecision = Omit<AuditDecision, "id" | "at" | "personName"> & { personName?: string };

/** What Audit's list is cut by: a scope, a person, a kind and a window, newest first. */
export interface DecisionFilter {
  clientId?: string | null;
  productId?: string | null;
  personId?: string | null;
  kind?: AuditKind | null;
  since?: string | null;
  until?: string | null;
  /** How many, newest first: `AUDIT_PAGE` unless named, and null for every one (AFK-8984). */
  limit?: number | null;
  /** The decisions after this one in the list's order, for a page or an export past it (AFK-8984). */
  after?: { at: string; id: string } | null;
}

export function decisionOf(r: DecisionRow): AuditDecision {
  return {
    id: r.id,
    at: r.at,
    person: r.person_id ? { id: r.person_id, name: r.person_name } : null,
    personName: r.person_name,
    asRole: r.as_role,
    asSource: r.as_source,
    kind: r.kind as AuditKind,
    verdict: r.verdict === "approve" || r.verdict === "decline" ? r.verdict : null,
    what: r.what,
    on: r.on_ref,
    clientId: r.client_id,
    productId: r.product_id,
    gate: r.gate,
    group: (r.approver_group as ApproverGroup | null) ?? null,
    policyDocId: r.policy_doc_id,
    policyAcceptedAt: r.policy_accepted_at,
  };
}

export function heldOf(r: HeldRow): HeldSetting {
  const actor = (id: string | null, name: string | null): Actor | null => (id ? { id, name: name ?? "" } : null);
  return {
    id: r.id,
    what: r.what as HeldSettingWhat,
    scope: scopeOf(r.scope_kind, r.scope_id),
    group: (r.approver_group as ApproverGroup | null) ?? null,
    value: r.value,
    was: r.was,
    askedAt: r.asked_at,
    askedBy: actor(r.asked_by_person_id, r.asked_by_person_name),
    askedByName: r.asked_by_person_name,
    settledAt: r.settled_at,
    outcome: (r.outcome as HeldSetting["outcome"]) ?? null,
    settledBy: actor(r.settled_by_person_id, r.settled_by_person_name),
    note: r.note,
  };
}

/** A decision's columns, in the insert's order after its id and time. */
export function decisionColumns(d: NewDecision): unknown[] {
  return [
    d.person?.id ?? null,
    d.personName ?? d.person?.name ?? "",
    d.asRole,
    d.asSource,
    d.kind,
    d.verdict ?? null,
    d.what,
    d.on ?? null,
    d.clientId ?? null,
    d.productId ?? null,
    d.gate ?? null,
    d.group ?? null,
    d.policyDocId ?? null,
    d.policyAcceptedAt ?? null,
  ];
}

export const DECISION_INSERT = `INSERT INTO audit_decisions
  (id, at, person_id, person_name, as_role, as_source, kind, verdict, what, on_ref, client_id, product_id, gate, approver_group, policy_doc_id, policy_accepted_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Audit's list as one statement and its parameters. A client's rows include
 * its products'. With `select`, those columns of the filtered rows,
 * unordered and uncut, for a count or a grouping; else every column, newest
 * first, cut at `limit` (AFK-8984).
 */
export function decisionQuery(f: DecisionFilter, clientProducts: string[] | null, select = "*"): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.productId) {
    where.push("product_id = ?");
    params.push(f.productId);
  } else if (f.clientId) {
    const ids = clientProducts ?? [];
    where.push(`(client_id = ?${ids.length ? ` OR product_id IN (${ids.map(() => "?").join(", ")})` : ""})`);
    params.push(f.clientId, ...ids);
  }
  if (f.personId) {
    where.push("person_id = ?");
    params.push(f.personId);
  }
  if (f.kind) {
    where.push("kind = ?");
    params.push(f.kind);
  }
  if (f.since) {
    where.push("at >= ?");
    params.push(f.since);
  }
  if (f.until) {
    where.push("at < ?");
    params.push(f.until);
  }
  // Newest first, a tie on the time by id: the next page starts past the last row's pair.
  if (f.after) {
    where.push("(at < ? OR (at = ? AND id > ?))");
    params.push(f.after.at, f.after.at, f.after.id);
  }
  const filtered = `FROM audit_decisions${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  if (select !== "*") return { sql: `SELECT ${select} ${filtered}`, params };
  const limit = f.limit === null ? "" : " LIMIT ?";
  if (f.limit !== null) params.push(Math.max(1, f.limit ?? AUDIT_PAGE));
  return { sql: `SELECT * ${filtered} ORDER BY at DESC, id${limit}`, params };
}

/**
 * Approvals that name who may give them, and Audit (AFK-1041): one row per
 * decision a person made, written as it is made, and the settings that wait
 * for a Guardrail approver other than their asker. What counts and who may
 * decide is `approvals.ts`; nothing here decides it.
 */
export function makeAudit(db: PgDb) {
  const insert = db.prepare(DECISION_INSERT);
  const get = db.prepare("SELECT * FROM audit_decisions WHERE id = ?");
  const votes = db.prepare("SELECT * FROM audit_decisions WHERE gate = ? ORDER BY at, id");
  const votesOf = db.prepare("SELECT * FROM audit_decisions WHERE gate = ANY(ARRAY(SELECT json_array_elements_text(?::json))) ORDER BY at, id");
  const productsOf = db.prepare("SELECT id FROM products WHERE client_id = ?");
  const insertHeld = db.prepare(
    `INSERT INTO held_settings (id, what, scope_kind, scope_id, approver_group, value, was, asked_at, asked_by_person_id, asked_by_person_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, statement_timestamp(), ?, ?)`,
  );
  const getHeld = db.prepare("SELECT * FROM held_settings WHERE id = ?");
  const openHeld = db.prepare("SELECT * FROM held_settings WHERE settled_at IS NULL ORDER BY asked_at, id");
  const settleHeld = db.prepare(
    `UPDATE held_settings SET settled_at = statement_timestamp(), outcome = ?, settled_by_person_id = ?, settled_by_person_name = ?, note = ?
     WHERE id = ? AND settled_at IS NULL`,
  );

  const siem = siemQueue(db);

  /** Record one decision, stamped now, and queue it for the SIEM export (AFK-1061). */
  async function recordDecision(d: NewDecision): Promise<AuditDecision> {
    const id = randomUUID();
    await insert.run(id, new Date().toISOString(), ...decisionColumns(d));
    const decision = decisionOf((await get.get(id)) as DecisionRow);
    await siem({ stream: "decision", clientId: decision.clientId, productId: decision.productId, record: { ...decision } });
    return decision;
  }

  /** Audit's rows, newest first. */
  async function listDecisions(f: DecisionFilter = {}): Promise<AuditDecision[]> {
    const ids = f.clientId && !f.productId ? ((await productsOf.all(f.clientId)) as { id: string }[]).map((r) => r.id) : null;
    const { sql, params } = decisionQuery(f, ids);
    return ((await db.prepare(sql).all(...params)) as DecisionRow[]).map(decisionOf);
  }

  /** How many decisions the filter holds, whatever the page shows of them (AFK-8984). */
  async function countDecisions(f: DecisionFilter = {}): Promise<number> {
    const ids = f.clientId && !f.productId ? ((await productsOf.all(f.clientId)) as { id: string }[]).map((r) => r.id) : null;
    const { sql, params } = decisionQuery({ ...f, after: null }, ids, "count(*) AS n");
    return Number(((await db.prepare(sql).get(...params)) as { n: number | string }).n);
  }

  /** Everyone who decided anything the filter holds, by id with the name they decided under, for Audit's person filter (AFK-8984). */
  async function decidersOf(f: DecisionFilter = {}): Promise<{ id: string; name: string }[]> {
    const ids = f.clientId && !f.productId ? ((await productsOf.all(f.clientId)) as { id: string }[]).map((r) => r.id) : null;
    const { sql, params } = decisionQuery({ ...f, after: null }, ids, "person_id, max(person_name) AS person_name");
    const rows = (await db.prepare(`${sql} GROUP BY person_id`).all(...params)) as { person_id: string | null; person_name: string }[];
    return rows.flatMap((r) => (r.person_id ? [{ id: r.person_id, name: r.person_name }] : [])).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Every decision on these refs, oldest first, in one statement: the record's export (AFK-3776). */
  async function decisionsOn(refs: string[]): Promise<AuditDecision[]> {
    if (refs.length === 0) return [];
    const rows = (await db
      .prepare("SELECT * FROM audit_decisions WHERE on_ref IN (SELECT value FROM json_array_elements_text(?::json) AS value) ORDER BY at, id")
      .all(JSON.stringify([...new Set(refs)]))) as DecisionRow[];
    return rows.map(decisionOf);
  }

  /** Each signed policy and acceptance stamp a product's decisions were judged against, oldest first: the record's export (AFK-3776). */
  async function policyStampsOf(productId: string): Promise<{ docId: string; acceptedAt: string }[]> {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT policy_doc_id, policy_accepted_at FROM audit_decisions
          WHERE product_id = ? AND policy_doc_id IS NOT NULL AND policy_accepted_at IS NOT NULL
          ORDER BY policy_accepted_at, policy_doc_id`,
      )
      .all(productId)) as { policy_doc_id: string; policy_accepted_at: string }[];
    return rows.map((r) => ({ docId: r.policy_doc_id, acceptedAt: r.policy_accepted_at }));
  }

  /** Every vote on one gate, oldest first. */
  async function gateVotes(gate: string): Promise<AuditDecision[]> {
    return ((await votes.all(gate)) as DecisionRow[]).map(decisionOf);
  }

  /** Every vote on each of several gates, oldest first, in one statement (AFK-2127); a gate nobody voted on maps to none. */
  async function gatesVotes(gates: readonly string[]): Promise<Map<string, AuditDecision[]>> {
    const out = new Map<string, AuditDecision[]>(gates.map((g) => [g, []]));
    if (!gates.length) return out;
    for (const r of (await votesOf.all(JSON.stringify([...new Set(gates)]))) as DecisionRow[]) out.get(r.gate ?? "")?.push(decisionOf(r));
    return out;
  }

  /** Ask for a held setting, stamped now. */
  async function askHeldSetting(args: {
    what: HeldSettingWhat;
    scope: RoleScope;
    group: ApproverGroup | null;
    value: string;
    was: string;
    by: Actor | null;
    byName: string;
  }): Promise<HeldSetting> {
    const id = randomUUID();
    const [kind, scopeId] = scopeColumns(args.scope);
    await insertHeld.run(id, args.what, kind, scopeId, args.group, args.value, args.was, args.by?.id ?? null, args.byName);
    return heldOf((await getHeld.get(id)) as HeldRow);
  }

  async function getHeldSetting(id: string): Promise<HeldSetting | null> {
    const r = (await getHeld.get(id)) as HeldRow | undefined;
    return r ? heldOf(r) : null;
  }

  async function openHeldSettings(): Promise<HeldSetting[]> {
    return ((await openHeld.all()) as HeldRow[]).map(heldOf);
  }

  /** Settle a held setting once; null where it was already settled or isn't there. */
  async function settleHeldSetting(
    id: string,
    outcome: "approved" | "declined" | "withdrawn",
    by: Actor | null,
    note: string | null,
  ): Promise<HeldSetting | null> {
    const done = await settleHeld.run(outcome, by?.id ?? null, by?.name ?? null, note, id);
    return done.changes ? getHeldSetting(id) : null;
  }

  return { recordDecision, listDecisions, countDecisions, decidersOf, decisionsOn, policyStampsOf, gateVotes, gatesVotes, askHeldSetting, getHeldSetting, openHeldSettings, settleHeldSetting };
}
