import type { PgDb } from "./connection";
import type { AllowListSpec, ClientEgressEntryRecord, EgressEntryRecord, EgressSuggestion } from "../domain/delivery-chains";

interface EntryRow {
  product_id: string;
  host: string;
  port: number;
  spec: string;
  why: string;
  added_by: string;
  created_at: string | Date;
  updated_at: string | Date;
}

interface SuggestionRow {
  product_id: string;
  host: string;
  fetches: number;
  days: number;
  last_at: string | Date;
  found_at: string | Date;
  asked_at: string | Date | null;
  verdict: "safe" | "unsafe" | null;
  why: string | null;
  judged_at: string | Date | null;
  dismissed_at: string | Date | null;
  dismissed_by: string | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : v instanceof Date ? v.toISOString() : v);

const entryOf = (r: EntryRow): EgressEntryRecord => ({
  ...(JSON.parse(r.spec) as AllowListSpec),
  productId: r.product_id,
  host: r.host,
  port: Number(r.port),
  why: r.why,
  addedBy: r.added_by,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
});

/** A client's row (AFK-11819): an entry's own columns, under its client. */
type ClientEntryRow = Omit<EntryRow, "product_id"> & { client_id: string };

const clientEntryOf = (r: ClientEntryRow): ClientEgressEntryRecord => {
  const { productId: _none, ...rest } = entryOf({ ...r, product_id: "" });
  return { ...rest, clientId: r.client_id };
};

const suggestionOf = (r: SuggestionRow): EgressSuggestion => ({
  productId: r.product_id,
  host: r.host,
  fetches: Number(r.fetches),
  days: Number(r.days),
  lastAt: iso(r.last_at)!,
  foundAt: iso(r.found_at)!,
  askedAt: iso(r.asked_at),
  verdict: r.verdict ?? null,
  why: r.why,
  judgedAt: iso(r.judged_at),
  dismissedAt: iso(r.dismissed_at),
  dismissedBy: r.dismissed_by,
});

/** Only the spec's own fields, in a fixed order, so equal entries write equal text. */
export function specText(s: AllowListSpec): string {
  return JSON.stringify({
    mode: s.mode,
    ...(s.rules?.length ? { rules: s.rules } : {}),
    ...(s.inject?.length ? { inject: s.inject } : {}),
    ...(s.upgrades?.length ? { upgrades: s.upgrades } : {}),
    ...(s.upstreamCa ? { upstreamCa: s.upstreamCa } : {}),
  });
}

/** A host fetched by a product's research sessions, as the sweep counts it. */
export interface ResearchHostCount {
  productId: string;
  host: string;
  fetches: number;
  days: number;
  lastAt: string;
}

/**
 * Products' allow-lists and the hosts suggested for them (AFK-1006), and
 * clients' own allow-lists beside them (AFK-11819). What may
 * be written, and by whose yes, is `gateway/allow-list.ts`'s; nothing here
 * decides it.
 */
export function makeEgress(db: PgDb) {
  const now = () => new Date().toISOString();

  async function listEgressEntries(productId?: string): Promise<EgressEntryRecord[]> {
    const rows = (productId
      ? await db.prepare("SELECT * FROM egress_entries WHERE product_id = ? ORDER BY host, port").all(productId)
      : await db.prepare("SELECT * FROM egress_entries ORDER BY product_id, host, port").all()) as EntryRow[];
    return rows.map(entryOf);
  }

  /** A client's allow-list (every client's, unnamed), by host and port. */
  async function listClientEgressEntries(clientId?: string): Promise<ClientEgressEntryRecord[]> {
    const rows = (clientId
      ? await db.prepare("SELECT * FROM client_egress_entries WHERE client_id = ? ORDER BY host, port").all(clientId)
      : await db.prepare("SELECT * FROM client_egress_entries ORDER BY client_id, host, port").all()) as ClientEntryRow[];
    return rows.map(clientEntryOf);
  }

  async function getClientEgressEntry(clientId: string, host: string, port: number): Promise<ClientEgressEntryRecord | null> {
    const r = (await db.prepare("SELECT * FROM client_egress_entries WHERE client_id = ? AND host = ? AND port = ?").get(clientId, host, port)) as ClientEntryRow | undefined;
    return r ? clientEntryOf(r) : null;
  }

  async function putClientEgressEntry(clientId: string, host: string, port: number, spec: AllowListSpec, why: string, addedBy: string): Promise<ClientEgressEntryRecord> {
    const at = now();
    await db
      .prepare(
        `INSERT INTO client_egress_entries (client_id, host, port, spec, why, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (client_id, host, port) DO UPDATE SET spec = excluded.spec, why = excluded.why, added_by = excluded.added_by, updated_at = excluded.updated_at`,
      )
      .run(clientId, host, port, specText(spec), why, addedBy, at, at);
    return (await getClientEgressEntry(clientId, host, port))!;
  }

  async function removeClientEgressEntry(clientId: string, host: string, port: number): Promise<boolean> {
    return (await db.prepare("DELETE FROM client_egress_entries WHERE client_id = ? AND host = ? AND port = ?").run(clientId, host, port)).changes > 0;
  }

  /** Which of these products' allow-lists name one of `hosts` (AFK-10360), in one statement, hosts read in any case. */
  async function productsAllowing(productIds: string[], hosts: string[]): Promise<string[]> {
    if (!productIds.length || !hosts.length) return [];
    const rows = (await db
      .prepare(
        "SELECT DISTINCT product_id FROM egress_entries WHERE product_id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND lower(host) IN (SELECT value FROM json_array_elements_text(?::json) AS value)",
      )
      .all(JSON.stringify(productIds), JSON.stringify(hosts.map((h) => h.toLowerCase())))) as { product_id: string }[];
    return rows.map((r) => r.product_id);
  }

  async function getEgressEntry(productId: string, host: string, port: number): Promise<EgressEntryRecord | null> {
    const r = (await db.prepare("SELECT * FROM egress_entries WHERE product_id = ? AND host = ? AND port = ?").get(productId, host, port)) as EntryRow | undefined;
    return r ? entryOf(r) : null;
  }

  async function putEgressEntry(productId: string, host: string, port: number, spec: AllowListSpec, why: string, addedBy: string): Promise<EgressEntryRecord> {
    const at = now();
    await db
      .prepare(
        `INSERT INTO egress_entries (product_id, host, port, spec, why, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (product_id, host, port) DO UPDATE SET spec = excluded.spec, why = excluded.why, added_by = excluded.added_by, updated_at = excluded.updated_at`,
      )
      .run(productId, host, port, specText(spec), why, addedBy, at, at);
    return (await getEgressEntry(productId, host, port))!;
  }

  async function removeEgressEntry(productId: string, host: string, port: number): Promise<boolean> {
    return (await db.prepare("DELETE FROM egress_entries WHERE product_id = ? AND host = ? AND port = ?").run(productId, host, port)).changes > 0;
  }

  /**
   * A write of an entry only where none stands for that host and port, or
   * the one standing was added by `addedBy`'s own kind (`ownPrefix`), in one
   * statement (AFK-13476): a proof's steps never overwrite a person's entry.
   * Null where another's entry stands and nothing was written.
   */
  async function putOwnEgressEntry(
    productId: string,
    { host, port, spec, why, addedBy }: { host: string; port: number; spec: AllowListSpec; why: string; addedBy: string },
    ownPrefix: string,
  ): Promise<EgressEntryRecord | null> {
    const at = now();
    const wrote = await db
      .prepare(
        `INSERT INTO egress_entries (product_id, host, port, spec, why, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (product_id, host, port) DO UPDATE SET spec = excluded.spec, why = excluded.why, added_by = excluded.added_by, updated_at = excluded.updated_at
         WHERE starts_with(egress_entries.added_by, ?)`,
      )
      .run(productId, host, port, specText(spec), why, addedBy, at, at, ownPrefix);
    return wrote.changes > 0 ? await getEgressEntry(productId, host, port) : null;
  }

  /** A removal only of an entry `ownPrefix`'s kind added, in one statement (AFK-13476); false where none such stands. */
  async function removeOwnEgressEntry(productId: string, host: string, port: number, ownPrefix: string): Promise<boolean> {
    return (await db.prepare("DELETE FROM egress_entries WHERE product_id = ? AND host = ? AND port = ? AND starts_with(added_by, ?)").run(productId, host, port, ownPrefix)).changes > 0;
  }

  /**
   * The hosts each product's research sessions fetched since `since`: the
   * URLs of `research_runs.fetches` (searches aside), counted per host, with
   * the days they fell on.
   */
  async function researchHostCounts(since: string): Promise<ResearchHostCount[]> {
    const rows = (await db
      .prepare(
        `SELECT COALESCE(CASE WHEN s.altitude = 'product' THEN s.attach_id END, t.product_id) AS product_id,
                lower(substring(f->>'target' from '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^@/]*@)?([^/:?#]+)')) AS host,
                count(*)::int AS fetches,
                count(DISTINCT to_char(r.at AT TIME ZONE 'UTC', 'YYYY-MM-DD'))::int AS days,
                max(r.at) AS last_at
           FROM research_runs r
           JOIN sessions s ON s.id = r.session_id
           LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
           CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.fetches, '[]'::jsonb)) AS f
          WHERE r.at >= ?::timestamptz AND f->>'kind' <> 'search'
          GROUP BY 1, 2`,
      )
      .all(since)) as { product_id: string; host: string | null; fetches: number; days: number; last_at: string | Date }[];
    return rows
      .filter((r) => !!r.host && !!r.product_id)
      .map((r) => ({ productId: r.product_id, host: r.host!, fetches: Number(r.fetches), days: Number(r.days), lastAt: iso(r.last_at)! }));
  }

  /** Record a host as suggested, or bring its counts up to date; a verdict or a dismissal stands. */
  async function noteEgressSuggestion(c: ResearchHostCount): Promise<{ suggestion: EgressSuggestion; fresh: boolean }> {
    const at = now();
    const prior = await getEgressSuggestion(c.productId, c.host);
    await db
      .prepare(
        `INSERT INTO egress_suggestions (product_id, host, fetches, days, last_at, found_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (product_id, host) DO UPDATE SET fetches = excluded.fetches, days = excluded.days, last_at = excluded.last_at`,
      )
      .run(c.productId, c.host, c.fetches, c.days, c.lastAt, at);
    return { suggestion: (await getEgressSuggestion(c.productId, c.host))!, fresh: !prior };
  }

  async function getEgressSuggestion(productId: string, host: string): Promise<EgressSuggestion | null> {
    const r = (await db.prepare("SELECT * FROM egress_suggestions WHERE product_id = ? AND host = ?").get(productId, host)) as SuggestionRow | undefined;
    return r ? suggestionOf(r) : null;
  }

  /** A product's suggestions (every product's, unnamed), newest first, dismissed ones included. */
  async function listEgressSuggestions(productId?: string): Promise<EgressSuggestion[]> {
    const rows = (productId
      ? await db.prepare("SELECT * FROM egress_suggestions WHERE product_id = ? ORDER BY last_at DESC, host").all(productId)
      : await db.prepare("SELECT * FROM egress_suggestions ORDER BY last_at DESC, host").all()) as SuggestionRow[];
    return rows.map(suggestionOf);
  }

  async function markSuggestionsAsked(productId: string, hosts: string[], at: string = now()): Promise<void> {
    for (const host of hosts) await db.prepare("UPDATE egress_suggestions SET asked_at = ? WHERE product_id = ? AND host = ?").run(at, productId, host);
  }

  /**
   * The ask marked at `at` went into a session that never heard it
   * (AFK-5661): asked again, where it still reads `at` and is unjudged.
   * How many hosts went back.
   */
  async function unmarkSuggestionsAskedAt(productId: string, hosts: string[], at: string): Promise<number> {
    let changed = 0;
    for (const host of hosts) {
      changed += (
        await db
          .prepare("UPDATE egress_suggestions SET asked_at = NULL WHERE product_id = ? AND host = ? AND asked_at = ?::timestamptz AND verdict IS NULL")
          .run(productId, host, at)
      ).changes;
    }
    return changed;
  }

  /** The wake that asked never came up (AFK-2569): asked again, unless judged since. */
  async function unmarkSuggestionsAsked(productId: string, hosts: string[]): Promise<void> {
    for (const host of hosts) await db.prepare("UPDATE egress_suggestions SET asked_at = NULL WHERE product_id = ? AND host = ? AND verdict IS NULL").run(productId, host);
  }

  async function judgeEgressSuggestion(productId: string, host: string, verdict: "safe" | "unsafe", why: string): Promise<EgressSuggestion | null> {
    const changed = await db
      .prepare("UPDATE egress_suggestions SET verdict = ?, why = ?, judged_at = ? WHERE product_id = ? AND host = ?")
      .run(verdict, why, now(), productId, host);
    return changed.changes ? await getEgressSuggestion(productId, host) : null;
  }

  async function dismissEgressSuggestion(productId: string, host: string, by: string): Promise<boolean> {
    return (await db.prepare("UPDATE egress_suggestions SET dismissed_at = ?, dismissed_by = ? WHERE product_id = ? AND host = ? AND dismissed_at IS NULL").run(now(), by, productId, host)).changes > 0;
  }

  return {
    listEgressEntries,
    productsAllowing,
    getEgressEntry,
    putEgressEntry,
    removeEgressEntry,
    putOwnEgressEntry,
    removeOwnEgressEntry,
    listClientEgressEntries,
    getClientEgressEntry,
    putClientEgressEntry,
    removeClientEgressEntry,
    researchHostCounts,
    noteEgressSuggestion,
    getEgressSuggestion,
    listEgressSuggestions,
    markSuggestionsAsked,
    unmarkSuggestionsAskedAt,
    unmarkSuggestionsAsked,
    judgeEgressSuggestion,
    dismissEgressSuggestion,
  };
}
