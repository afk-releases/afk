import { prepareQuietly, type PgDb } from "./connection";
import type { BuildkitDisk, Cell, CellClient, CellCluster, CellDisk, CellEnvironments, CellGatewayConfig, CellReport, CellShare, CellUnclaimed, PauseStrength } from "../cells/types";

interface CellRow {
  id: string;
  name: string;
  provider: string | null;
  cluster: string | null;
  pool_type: string | null;
  session_budget: number;
  chart_version: string | null;
  agent_version: string | null;
  architectures: string;
  environments: string | null;
  registry_disk: string | null;
  buildkit_disks: string | null;
  gateway_config: string | null;
  unclaimed: string | null;
  capabilities: string | null;
  adopts_checks: boolean | null;
  probe_forms: boolean | null;
  checks_pool: boolean | null;
  stamps_agent_image: boolean | null;
  closes_variants: boolean | null;
  reads_code_back: boolean | null;
  joined_at: string;
  last_seen_at: string | null;
  forgotten_at: string | null;
  kind: string;
  paused_strength: string | null;
  paused_at: string | null;
  paused_by: string | null;
}

/** A cell's environments as its agent reported them; null where it hasn't, or the JSON is unreadable. */
function readEnvironments(v: string | null): CellEnvironments | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as CellEnvironments;
  } catch {
    return null;
  }
}

/** A cell's Zot disk as its agent last read it; null where it hasn't, or the JSON is unreadable. */
function readRegistryDisk(v: string | null): CellDisk | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as CellDisk;
  } catch {
    return null;
  }
}

/** Its BuildKits' disks as last said (AFK-6222); none where none was, or it doesn't parse. */
function readBuildkitDisks(v: string | null): BuildkitDisk[] {
  if (!v) return [];
  try {
    const list = JSON.parse(v) as unknown;
    return Array.isArray(list) ? (list as BuildkitDisk[]) : [];
  } catch {
    return [];
  }
}

/** A cell's gateway config size as its agent last said it; null where it hasn't, or the JSON is unreadable. */
function readGatewayConfig(v: string | null): CellGatewayConfig | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as CellGatewayConfig;
  } catch {
    return null;
  }
}

/** What a cell holds unclaimed as its agent last said it (AFK-3154); none where it hasn't, or the JSON is unreadable. */
function readUnclaimed(v: string | null): CellUnclaimed[] {
  if (!v) return [];
  try {
    return JSON.parse(v) as CellUnclaimed[];
  } catch {
    return [];
  }
}

/** What a cell's cluster can do as its agent last read it (AFK-2628); null where it hasn't, or the JSON is unreadable. */
function readCluster(v: string | null): CellCluster | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as CellCluster;
  } catch {
    return null;
  }
}

function toCell(r: CellRow): Cell {
  let architectures: string[] = [];
  try {
    architectures = JSON.parse(r.architectures) as string[];
  } catch {
    // An unreadable list reads as none.
  }
  return {
    id: r.id,
    name: r.name,
    provider: r.provider,
    cluster: r.cluster,
    poolType: r.pool_type,
    sessionBudget: r.session_budget,
    chartVersion: r.chart_version,
    agentVersion: r.agent_version,
    architectures,
    environments: readEnvironments(r.environments),
    registryDisk: readRegistryDisk(r.registry_disk),
    buildkitDisks: readBuildkitDisks(r.buildkit_disks),
    gatewayConfig: readGatewayConfig(r.gateway_config),
    unclaimed: readUnclaimed(r.unclaimed),
    capabilities: readCluster(r.capabilities),
    adoptsChecks: r.adopts_checks === true,
    probeForms: r.probe_forms === true,
    checksPool: r.checks_pool === true,
    stampsAgentImage: r.stamps_agent_image === true,
    closesVariants: r.closes_variants === true,
    readsCodeBack: r.reads_code_back === true,
    kind: r.kind === "local" ? "local" : "hosted",
    pause: r.paused_strength && r.paused_at
      ? {
          strength: r.paused_strength as PauseStrength,
          at: r.paused_at,
          by: r.paused_by,
          // Paused at its first hello, dated from its join, and nobody has paused it since (AFK-3927).
          sinceJoin: r.paused_by === null && Date.parse(r.paused_at) === Date.parse(r.joined_at),
        }
      : null,
    joinedAt: r.joined_at,
    lastSeenAt: r.last_seen_at,
    forgottenAt: r.forgotten_at,
  };
}

/**
 * Cells joined to this hub (AFK-811), each as its agent last reported it.
 * The coordinator (`cells/coordinator.ts`) decides; this only keeps. Which
 * clients a cell serves is `clients.cell_id`, kept with the clients.
 */
export function makeCells(db: PgDb) {
  const one = db.prepare(`SELECT * FROM cells WHERE id = ?`);
  const all = db.prepare(`SELECT * FROM cells WHERE forgotten_at IS NULL AND kind = 'hosted' ORDER BY joined_at`);
  const local = db.prepare(`SELECT * FROM cells WHERE kind = 'local' LIMIT 1`);
  const insertLocal = db.prepare(
    `INSERT INTO cells (id, name, kind, provider, session_budget) VALUES ('local', ?, 'local', 'This Mac', ?) ON CONFLICT (id) DO NOTHING`,
  );
  const budget = db.prepare(`UPDATE cells SET session_budget = ? WHERE id = ?`);
  const pauseSet = db.prepare(
    `UPDATE cells SET paused_strength = ?, paused_at = COALESCE(paused_at, statement_timestamp()), paused_by = COALESCE(paused_by, ?) WHERE id = ?`,
  );
  const pauseClear = db.prepare(`UPDATE cells SET paused_strength = NULL, paused_at = NULL, paused_by = NULL WHERE id = ?`);
  const pauseJoined = db.prepare(
    `UPDATE cells SET paused_strength = 'turn', paused_at = joined_at, paused_by = NULL
      WHERE id = ? AND last_seen_at IS NULL AND paused_strength IS NULL`,
  );
  const sharesOf = db.prepare(`SELECT client_id, weight FROM cell_shares WHERE cell_id = ?`);
  const shareSet = db.prepare(
    `INSERT INTO cell_shares (cell_id, client_id, weight) VALUES (?, ?, ?)
      ON CONFLICT (cell_id, client_id) DO UPDATE SET weight = excluded.weight`,
  );
  const everyClient = db.prepare(`SELECT id, slug, name FROM clients ORDER BY lower(name)`);
  const everyShare = db.prepare(`SELECT cell_id, client_id, weight FROM cell_shares`);
  const everyClientCell = db.prepare(`SELECT id, slug, name, cell_id, cell_since FROM clients ORDER BY lower(name)`);
  const insert = db.prepare(`INSERT INTO cells (id, name) VALUES (?, ?)`);
  const domainName = db.prepare(`INSERT INTO cell_wildcard_domains (cell_id, domain) VALUES (?, ?)`);
  const domainOf = db.prepare(`SELECT domain FROM cell_wildcard_domains WHERE cell_id = ?`);
  const namingDomain = db.prepare(
    `SELECT d.cell_id FROM cell_wildcard_domains d JOIN cells c ON c.id = d.cell_id WHERE d.domain = ? AND c.forgotten_at IS NULL ORDER BY d.cell_id`,
  );
  const report = db.prepare(`
    UPDATE cells SET name = @name, provider = @provider, cluster = @cluster, pool_type = @poolType,
      session_budget = @sessionBudget, chart_version = @chartVersion, agent_version = @agentVersion,
      architectures = @architectures, environments = @environments,
      registry_disk = CASE WHEN @diskSaid::int = 1 THEN @registryDisk ELSE registry_disk END,
      buildkit_disks = CASE WHEN @buildkitSaid::int = 1 THEN @buildkitDisks ELSE buildkit_disks END,
      gateway_config = CASE WHEN @gatewaySaid::int = 1 THEN @gatewayConfig ELSE gateway_config END,
      unclaimed = CASE WHEN @unclaimedSaid::int = 1 THEN @unclaimed ELSE unclaimed END,
      capabilities = CASE WHEN @capabilitiesSaid::int = 1 THEN @capabilities ELSE capabilities END,
      adopts_checks = @adoptsChecks::boolean, probe_forms = @probeForms::boolean,
      checks_pool = @checksPool::boolean, stamps_agent_image = @stampsAgentImage::boolean,
      closes_variants = @closesVariants::boolean, reads_code_back = @readsCodeBack::boolean, last_seen_at = statement_timestamp()
    WHERE id = @id
  `);
  // Every poll stamps its cell, quietly and evicting nothing: no view changes
  // while it stays connected. One that was lost and is back is a change, and
  // nudges (AFK-718).
  const seen = prepareQuietly(db, `UPDATE cells SET last_seen_at = statement_timestamp() WHERE id = ?`, {
    evicts: false,
  });
  const back = db.prepare(
    `UPDATE cells SET last_seen_at = statement_timestamp() WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
  );
  const forget = db.prepare(
    `UPDATE cells SET forgotten_at = statement_timestamp() WHERE id = ? AND forgotten_at IS NULL`,
  );
  const unassign = db.prepare(`UPDATE clients SET cell_id = NULL WHERE cell_id = ?`);
  const served = db.prepare(`SELECT id, slug, name, cell_since FROM clients WHERE cell_id = ? ORDER BY lower(name)`);
  const servedProducts = db.prepare(`SELECT p.client_id, p.slug FROM products p JOIN clients c ON c.id = p.client_id WHERE c.cell_id = ? ORDER BY p.slug`);
  const release = db.prepare(
    `INSERT INTO cell_releases (cell_id, client_id) SELECT id, ? FROM cells WHERE id = ?
      ON CONFLICT (cell_id, client_id) DO UPDATE SET released_at = statement_timestamp()`,
  );
  const unrelease = db.prepare(`DELETE FROM cell_releases WHERE cell_id = ? AND client_id = ?`);
  const releasedOf = db.prepare(`SELECT client_id, released_at FROM cell_releases WHERE cell_id = ? ORDER BY client_id`);
  // Sessions a person started since a time, by the client and product of
  // each, among the clients a cell serves (AFK-4344): a cell start a person
  // waited on that could claim a warm pod, or an exploration whose first
  // input a person typed, which counts the starts from before cell_start.
  const personStarts = db.prepare(
    `WITH started AS (
       SELECT e.session_id FROM session_events e
        WHERE e.type = 'cell_start' AND e.created_at > ?
          AND e.payload->>'person' = 'true' AND e.payload->>'pool' IS NOT NULL
       UNION
       SELECT s.id FROM sessions s
        CROSS JOIN LATERAL (
          SELECT f.payload FROM session_events f
           WHERE f.session_id = s.id AND f.type = 'user_input' ORDER BY f.seq LIMIT 1
        ) first
        WHERE s.created_at > ? AND s.altitude <> 'todo' AND s.mode IS NULL
          AND first.payload->'person' IS NOT NULL AND first.payload->>'wake' IS NULL
     )
     SELECT cl.id AS client_id, p.slug AS product_slug, count(*)::int AS starts
       FROM started st
       JOIN sessions s ON s.id = st.session_id
       LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
       LEFT JOIN products p ON p.id = CASE s.altitude WHEN 'product' THEN s.attach_id WHEN 'todo' THEN t.product_id END
       JOIN clients cl ON cl.id = CASE s.altitude WHEN 'client' THEN s.attach_id ELSE p.client_id END
      WHERE cl.cell_id = ?
      GROUP BY cl.id, p.slug`,
  );

  /** A cell by id, forgotten or not; null where there is none. */
  async function getCell(id: string): Promise<Cell | null> {
    const r = (await one.get(id)) as CellRow | undefined;
    return r ? toCell(r) : null;
  }

  /** Every hosted cell not forgotten, oldest first: the local cell is `getLocalCell`'s. */
  async function listCells(): Promise<Cell[]> {
    return ((await all.all()) as CellRow[]).map(toCell);
  }

  /** A cell joins: its row, named for now, filled at its first hello. */
  async function addCell(id: string, name: string): Promise<Cell> {
    await insert.run(id, name);
    return (await getCell(id))!;
  }

  /** The domain an Admin named at Add a cell for the cell its join token makes (AFK-7716). */
  async function nameCellWildcardDomain(cellId: string, domain: string): Promise<void> {
    await domainName.run(cellId, domain);
  }

  /** The wildcard domain an Admin named for a cell at Add a cell; null where none was. */
  async function cellWildcardDomain(cellId: string): Promise<string | null> {
    const r = (await domainOf.get(cellId)) as { domain: string } | undefined;
    return r?.domain ?? null;
  }

  /** The joined cells, forgotten ones left out, an Admin named a domain for: two or more is a clash. */
  async function cellsNamingWildcardDomain(domain: string): Promise<string[]> {
    return ((await namingDomain.all(domain)) as { cell_id: string }[]).map((r) => r.cell_id);
  }

  /** An agent's hello: what the cell is now, and that it was seen. */
  async function reportCell(id: string, r: CellReport): Promise<void> {
    await report.run({
      id,
      name: r.name,
      provider: r.provider,
      cluster: r.cluster,
      poolType: r.poolType,
      sessionBudget: Math.max(0, Math.floor(r.sessionBudget)),
      chartVersion: r.chartVersion,
      agentVersion: r.agentVersion,
      architectures: JSON.stringify(r.architectures ?? []),
      environments: r.environments ? JSON.stringify(r.environments) : null,
      // An agent older than AFK-1813 says nothing of its Zot's disk, which keeps what was last said.
      diskSaid: r.registryDisk !== undefined ? 1 : 0,
      registryDisk: r.registryDisk ? JSON.stringify(r.registryDisk) : null,
      // Nor does one older than AFK-6222 of its BuildKits' disks, nor one that has built nothing since it started.
      buildkitSaid: r.buildkitDisks !== undefined ? 1 : 0,
      buildkitDisks: r.buildkitDisks ? JSON.stringify(r.buildkitDisks) : null,
      // Nor does one older than AFK-1815 of its gateway's config, nor one not yet rendered since it restarted.
      gatewaySaid: r.gatewayConfig !== undefined ? 1 : 0,
      gatewayConfig: r.gatewayConfig ? JSON.stringify(r.gatewayConfig) : null,
      // Nor does one older than AFK-3154 of what it holds unclaimed, nor one not yet reconciled since it started.
      unclaimedSaid: r.unclaimed !== undefined ? 1 : 0,
      unclaimed: r.unclaimed ? JSON.stringify(r.unclaimed.map(({ clientId, namespaces }) => ({ clientId, namespaces }))) : null,
      // Nor does one older than AFK-2628 of its cluster.
      capabilitiesSaid: r.capabilities !== undefined ? 1 : 0,
      capabilities: r.capabilities ? JSON.stringify(r.capabilities) : null,
      // An agent older than AFK-4042 says nothing of adopting, which reads as no: it is asked no adopt.
      adoptsChecks: r.adoptsChecks === true,
      // Nor does one older than AFK-4639 of the probe forms beyond a GET, which reads as no: it is asked only GETs.
      probeForms: r.probeForms === true,
      // Nor does one older than AFK-5387 of a checks pool, which reads as none: its trains take landings one at a time.
      checksPool: r.checksPool === true,
      // Nor does one older than AFK-4677 of stamping its image, which reads as no: its releases' charts run the bundle.
      stampsAgentImage: r.stampsAgentImage === true,
      // Nor does one older than AFK-10222 of honouring a closed variant, which reads as no: no driver for a real platform runs there.
      closesVariants: r.closesVariants === true,
      // Nor does one older than AFK-11666 of a code-back run, which reads as no: no code-back run starts there.
      readsCodeBack: r.readsCodeBack === true,
    });
  }

  /** Stamp a cell's poll. `lostBefore` is when one last seen earlier counts as offline. */
  async function touchCell(id: string, lostBefore: string): Promise<void> {
    if ((await back.run(id, lostBefore)).changes === 0) await seen.run(id);
  }

  /** Forget a cell: its token is refused from now on, and its clients are left with no cell. */
  async function forgetCell(id: string): Promise<boolean> {
    return db.transaction(async () => {
      const changed = (await forget.run(id)).changes > 0;
      if (changed) await unassign.run(id);
      return changed;
    })();
  }

  /** The clients a cell serves, by name, each with when it was given the cell (AFK-3227) where that is known. */
  async function clientsOfCell(id: string): Promise<CellClient[]> {
    return ((await served.all(id)) as { id: string; slug: string | null; name: string; cell_since: string | null }[]).map((c) => ({
      id: c.id,
      slug: c.slug ?? c.id,
      name: c.name,
      ...(c.cell_since ? { since: c.cell_since } : {}),
    }));
  }

  /** The products of each client a cell serves, by slug (AFK-6259): what each client's reader on the cell's Zot reads. */
  async function productsServedBy(id: string): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const r of (await servedProducts.all(id)) as { client_id: string; slug: string }[]) out.set(r.client_id, [...(out.get(r.client_id) ?? []), r.slug]);
    return out;
  }

  /**
   * Release a client from a cell (AFK-3154): its agent removes the client's
   * namespaces there, and only then. Nothing where there is no such cell.
   */
  async function releaseFromCell(cellId: string, clientId: string): Promise<void> {
    await release.run(clientId, cellId);
  }

  /** A client assigned a cell again is no longer released from it. */
  async function unreleaseFromCell(cellId: string, clientId: string): Promise<void> {
    await unrelease.run(cellId, clientId);
  }

  /** The clients released from a cell, by id, each with when (AFK-3227). */
  async function releasedFromCell(cellId: string): Promise<{ clientId: string; at: string }[]> {
    return ((await releasedOf.all(cellId)) as { client_id: string; released_at: string }[]).map((r) => ({ clientId: r.client_id, at: r.released_at }));
  }

  /**
   * How many sessions a person started in a cell since a time (AFK-4344),
   * by client and product (null for one on no product): what its warm plan
   * orders the pools by.
   */
  async function personStartsInCell(cellId: string, since: string): Promise<{ clientId: string; productSlug: string | null; starts: number }[]> {
    return ((await personStarts.all(since, since, cellId)) as { client_id: string; product_slug: string | null; starts: number }[]).map((r) => ({
      clientId: r.client_id,
      productSlug: r.product_slug,
      starts: Number(r.starts),
    }));
  }

  /** The machine afk runs on as a cell (AFK-1188), or null where it has none yet. */
  async function getLocalCell(): Promise<Cell | null> {
    const r = (await local.get()) as CellRow | undefined;
    return r ? toCell(r) : null;
  }

  /** Make the local cell where there is none, with this name and ceiling; the cell either way. */
  async function ensureLocalCell(name: string, ceiling: number): Promise<Cell> {
    await insertLocal.run(name, Math.max(0, Math.floor(ceiling)));
    return (await getLocalCell())!;
  }

  /** Set a cell's budget by hand: the local cell's ceiling, a count of Do sessions. */
  async function setCellBudget(id: string, n: number): Promise<void> {
    await budget.run(Math.max(0, Math.floor(n)), id);
  }

  /**
   * Pause a cell at this strength, or resume it (null). A pause already
   * holding keeps when and by whom it began, and only its strength moves.
   */
  async function setCellPause(id: string, strength: PauseStrength | null, by: string | null): Promise<void> {
    if (strength === null) await pauseClear.run(id);
    else await pauseSet.run(strength, by, id);
  }

  /**
   * Pause a cell at `turn` from its join, where it has never said hello and
   * nobody has paused it (AFK-3927): its fence is unprobed until an Admin
   * resumes it. One seen before keeps whatever pause it has.
   */
  async function pauseJoinedCell(id: string): Promise<boolean> {
    return (await pauseJoined.run(id)).changes > 0;
  }

  /** The weights set in a cell; a client with none weighs 1. */
  async function cellShares(id: string): Promise<CellShare[]> {
    return ((await sharesOf.all(id)) as { client_id: string; weight: number }[]).map((r) => ({
      clientId: r.client_id,
      weight: r.weight,
    }));
  }

  /** The weights set in every cell, by cell id (AFK-2467): what `cellShares` gives for each, in one read. */
  async function everyCellShare(): Promise<Map<string, CellShare[]>> {
    const out = new Map<string, CellShare[]>();
    for (const r of (await everyShare.all()) as { cell_id: string; client_id: string; weight: number }[]) {
      out.set(r.cell_id, [...(out.get(r.cell_id) ?? []), { clientId: r.client_id, weight: r.weight }]);
    }
    return out;
  }

  /** Set a client's weight in a cell. */
  async function setCellShare(cellId: string, clientId: string, weight: number): Promise<void> {
    await shareSet.run(cellId, clientId, weight);
  }

  /** Every client, by name: what the local cell serves. */
  async function allClients(): Promise<CellClient[]> {
    return ((await everyClient.all()) as { id: string; slug: string | null; name: string }[]).map((c) => ({
      id: c.id,
      slug: c.slug ?? c.id,
      name: c.name,
    }));
  }

  /**
   * Every client by name, each with the cell it is served by (AFK-2467): what
   * `allClients` gives, and what `clientsOfCell` gives for each cell, in one read.
   */
  async function clientsWithCells(): Promise<(CellClient & { cellId: string | null })[]> {
    return ((await everyClientCell.all()) as { id: string; slug: string | null; name: string; cell_id: string | null; cell_since: string | null }[]).map((c) => ({
      id: c.id,
      slug: c.slug ?? c.id,
      name: c.name,
      ...(c.cell_since ? { since: c.cell_since } : {}),
      cellId: c.cell_id,
    }));
  }

  return {
    getCell,
    listCells,
    addCell,
    nameCellWildcardDomain,
    cellWildcardDomain,
    cellsNamingWildcardDomain,
    reportCell,
    touchCell,
    forgetCell,
    clientsOfCell,
    productsServedBy,
    releaseFromCell,
    unreleaseFromCell,
    releasedFromCell,
    personStartsInCell,
    getLocalCell,
    ensureLocalCell,
    setCellBudget,
    setCellPause,
    pauseJoinedCell,
    cellShares,
    setCellShare,
    allClients,
    everyCellShare,
    clientsWithCells,
  };
}
