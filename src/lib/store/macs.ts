import { randomUUID } from "node:crypto";
import { prepareQuietly, type PgDb } from "./connection";
import { printerKey, readRoles, readUnready, type Mac, type MacDeviceClient, type MacJob, type MacJobKind, type MacJobNeeds, type MacJobState, type MacReport } from "../mac-service/types";

interface MacRow {
  id: string;
  name: string;
  model: string | null;
  memory_gb: number | null;
  host: string | null;
  local: number;
  agent_version: string | null;
  build_slots: number;
  sim_slots: number;
  xcodes: string;
  runtimes: string;
  device_types: string;
  devices: string;
  network: string;
  roles: string;
  lease_users: number;
  guest: number;
  unready: string | null;
  draining: number;
  joined_at: string;
  last_seen_at: string | null;
  forgotten_at: string | null;
}

interface JobRow {
  id: string;
  kind: MacJobKind;
  session_id: string | null;
  todo_ref: string | null;
  label: string;
  needs: string;
  spec: string;
  state: MacJobState;
  mac_id: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  dispatched_at: string | null;
  stop_requested_at: string | null;
  result: string | null;
  log: string | null;
  error: string | null;
}

function parse<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function toMac(r: MacRow): Mac {
  return {
    id: r.id,
    name: r.name,
    model: r.model,
    memoryGb: r.memory_gb,
    host: r.host,
    local: r.local === 1,
    agentVersion: r.agent_version,
    buildSlots: r.build_slots,
    simSlots: r.sim_slots,
    xcodes: parse(r.xcodes, []),
    runtimes: parse(r.runtimes, []),
    deviceTypes: parse(r.device_types, []),
    devices: parse(r.devices, []),
    network: parse(r.network, []),
    roles: readRoles(parse(r.roles, null)),
    leaseUsers: r.lease_users === 1,
    guest: r.guest === 1,
    unready: readUnready(parse(r.unready, null)),
    draining: r.draining === 1,
    joinedAt: r.joined_at,
    lastSeenAt: r.last_seen_at,
    forgottenAt: r.forgotten_at,
  };
}

function toJob(r: JobRow): MacJob {
  return {
    id: r.id,
    kind: r.kind,
    sessionId: r.session_id,
    todoRef: r.todo_ref,
    label: r.label,
    needs: parse(r.needs, {}),
    spec: parse(r.spec, {}),
    state: r.state,
    macId: r.mac_id,
    createdAt: r.created_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    dispatchedAt: r.dispatched_at,
    stopRequestedAt: r.stop_requested_at,
    result: parse(r.result, null),
    log: r.log,
    error: r.error,
  };
}

/**
 * The state a guarded `updateMacJob` assumes (AFK-654): "queued" applies only
 * to a job still queued (placement), "live" only to one not yet ended (an end
 * or an agent's report), "undispatched" only to one not ended and not yet
 * handed to its Mac (a stop that ends it here rather than asking the Mac).
 * Under Postgres a stop, a hello, a poll or a sweep can move the job between
 * the read that decided and this write; the guard keeps that move.
 */
export type MacJobGuard = "queued" | "live" | "undispatched";

const GUARD_SQL: Record<MacJobGuard, string> = {
  queued: " AND state = 'queued'",
  live: " AND state NOT IN ('done', 'failed', 'released', 'cancelled')",
  undispatched: " AND state NOT IN ('done', 'failed', 'released', 'cancelled') AND dispatched_at IS NULL",
};

/** What `updateMacJob` may change. */
export interface MacJobPatch {
  state?: MacJobState;
  macId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  dispatchedAt?: string | null;
  stopRequestedAt?: string | null;
  result?: Record<string, unknown> | null;
  log?: string | null;
  error?: string | null;
}

const PATCH_COLUMNS: Record<keyof MacJobPatch, string> = {
  state: "state",
  macId: "mac_id",
  startedAt: "started_at",
  endedAt: "ended_at",
  dispatchedAt: "dispatched_at",
  stopRequestedAt: "stop_requested_at",
  result: "result",
  log: "log",
  error: "error",
};

/**
 * The Mac service's pool and queue (AFK-646): each Mac as its agent last
 * reported it, and every build, test, simulator lease and printer lease
 * (AFK-644), queued, running or ended. The coordinator (`mac-service/coordinator.ts`) decides; this
 * only keeps.
 */
export function makeMacs(db: PgDb) {
  const one = db.prepare(`SELECT * FROM macs WHERE id = ?`);
  const all = db.prepare(`SELECT * FROM macs WHERE forgotten_at IS NULL ORDER BY joined_at`);
  const insert = db.prepare(`INSERT INTO macs (id, name, guest) VALUES (?, ?, ?)`);
  const report = db.prepare(`
    UPDATE macs SET name = @name, model = @model, memory_gb = @memoryGb, host = @host, local = @local,
      agent_version = @agentVersion, build_slots = @buildSlots, sim_slots = @simSlots,
      xcodes = @xcodes, runtimes = @runtimes, device_types = @deviceTypes, devices = @devices, network = @network,
      roles = @roles, lease_users = @leaseUsers, unready = @unready,
      last_seen_at = statement_timestamp()
    WHERE id = @id
  `);
  // Every poll stamps its Mac, quietly: no view changes while it stays
  // online. One that was lost and is back is a change, and nudges (AFK-718).
  const seen = prepareQuietly(db, `UPDATE macs SET last_seen_at = statement_timestamp() WHERE id = ?`);
  const back = db.prepare(
    `UPDATE macs SET last_seen_at = statement_timestamp() WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
  );
  const drain = db.prepare(`UPDATE macs SET draining = ? WHERE id = ?`);
  const forget = db.prepare(
    `UPDATE macs SET forgotten_at = statement_timestamp() WHERE id = ? AND forgotten_at IS NULL`,
  );

  const deviceClients = db.prepare(`SELECT mac_id, kind, device_key, client_id FROM mac_device_clients ORDER BY mac_id, kind, device_key`);
  const deviceClientOne = db.prepare(`SELECT client_id FROM mac_device_clients WHERE mac_id = ? AND kind = ? AND device_key = ?`);
  const deviceClientSet = db.prepare(`
    INSERT INTO mac_device_clients (mac_id, kind, device_key, client_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (mac_id, kind, device_key) DO UPDATE SET client_id = excluded.client_id, set_at = statement_timestamp()
  `);
  const deviceClientClear = db.prepare(`DELETE FROM mac_device_clients WHERE mac_id = ? AND kind = ? AND device_key = ?`);

  const jobOne = db.prepare(`SELECT * FROM mac_jobs WHERE id = ?`);
  const jobInsert = db.prepare(`
    INSERT INTO mac_jobs (id, kind, session_id, todo_ref, label, needs, spec, state)
    VALUES (@id, @kind, @sessionId, @todoRef, @label, @needs, @spec, 'queued')
  `);
  const jobsLive = db.prepare(
    `SELECT * FROM mac_jobs WHERE state IN ('queued', 'running', 'leased') ORDER BY created_at, rowid`,
  );
  const jobsOfSession = db.prepare(`SELECT * FROM mac_jobs WHERE session_id = ? ORDER BY created_at, rowid`);
  const jobsEndedSince = db.prepare(
    `SELECT * FROM mac_jobs WHERE ended_at >= ? ORDER BY ended_at DESC LIMIT ?`,
  );
  // Of the builds and tests a Mac holds files for, those no session can name
  // any more (AFK-872): ended, and their session gone, attached to no one, or
  // on a todo that has closed. One read for the whole list.
  const jobsUnnamed = db.prepare(`
    SELECT j.id FROM mac_jobs j
    LEFT JOIN sessions s ON s.id = j.session_id
    LEFT JOIN todos t ON s.altitude = 'todo' AND t.id = s.attach_id
    WHERE j.id IN (SELECT value FROM json_array_elements_text(?::json) AS value) AND j.mac_id = ? AND j.kind IN ('build', 'test') AND j.ended_at IS NOT NULL
      AND (s.id IS NULL OR t.state = 'closed')
  `);
  // Jobs that ended a week ago: no view is waiting for them to go.
  const prune = prepareQuietly(db, `DELETE FROM mac_jobs WHERE ended_at IS NOT NULL AND ended_at < ?`);
  const dispatch = db.prepare(`
    UPDATE mac_jobs SET dispatched_at = statement_timestamp()
    WHERE id = ? AND mac_id = ? AND state = 'running' AND dispatched_at IS NULL
  `);

  /** A Mac by id, forgotten or not; null where there is none. */
  async function getMac(id: string): Promise<Mac | null> {
    const r = (await one.get(id)) as MacRow | undefined;
    return r ? toMac(r) : null;
  }

  /** The pool: every Mac not forgotten, oldest first. */
  async function listMacs(): Promise<Mac[]> {
    return ((await all.all()) as MacRow[]).map(toMac);
  }

  /** A Mac joins: its row, named for now, filled at its first hello. `guest` only from the join itself, never a hello (AFK-9550). */
  async function addMac(id: string, name: string, guest = false): Promise<Mac> {
    await insert.run(id, name, guest ? 1 : 0);
    return (await getMac(id))!;
  }

  /** An agent's hello: what the Mac has now, and that it was seen. */
  async function reportMac(id: string, r: MacReport): Promise<void> {
    await report.run({
      id,
      name: r.name,
      model: r.model,
      memoryGb: r.memoryGb,
      host: r.host,
      local: r.local ? 1 : 0,
      agentVersion: r.agentVersion,
      buildSlots: Math.max(0, Math.floor(r.buildSlots)),
      simSlots: Math.max(0, Math.floor(r.simSlots)),
      xcodes: JSON.stringify(r.xcodes),
      runtimes: JSON.stringify(r.runtimes),
      deviceTypes: JSON.stringify(r.deviceTypes),
      devices: JSON.stringify(r.devices),
      network: JSON.stringify(r.network ?? []),
      roles: JSON.stringify(r.roles),
      leaseUsers: r.leaseUsers ? 1 : 0,
      unready: r.unready ? JSON.stringify(r.unready) : null,
    });
  }

  /** Stamp a Mac's poll. `lostBefore` is when one last seen earlier counts as offline. */
  async function touchMac(id: string, lostBefore: string): Promise<void> {
    if ((await back.run(id, lostBefore)).changes === 0) await seen.run(id);
  }

  async function setMacDraining(id: string, draining: boolean): Promise<void> {
    await drain.run(draining ? 1 : 0, id);
  }

  /** Forget a Mac: it leaves the pool, and its token is refused from now on. */
  async function forgetMac(id: string): Promise<boolean> {
    return (await forget.run(id)).changes > 0;
  }

  /** The client each assigned till and printer serves (AFK-4143), by Mac, kind and `printerKey` of its name. */
  async function listDeviceClients(): Promise<MacDeviceClient[]> {
    return ((await deviceClients.all()) as { mac_id: string; kind: MacDeviceClient["kind"]; device_key: string; client_id: string }[]).map((r) => ({
      macId: r.mac_id,
      kind: r.kind,
      key: r.device_key,
      clientId: r.client_id,
    }));
  }

  /** Set the client a device on a Mac serves, or null for none: the client it served before, null where none. */
  async function setDeviceClient(macId: string, kind: MacDeviceClient["kind"], name: string, clientId: string | null): Promise<string | null> {
    const key = printerKey(name);
    // One transaction, so two people setting one device take turns and each reads the other's write as before.
    return await db.transaction(async () => {
      const before = ((await deviceClientOne.get(macId, kind, key)) as { client_id: string } | undefined)?.client_id ?? null;
      if (clientId) await deviceClientSet.run(macId, kind, key, clientId);
      else await deviceClientClear.run(macId, kind, key);
      return before;
    })();
  }

  async function getMacJob(id: string): Promise<MacJob | null> {
    const r = (await jobOne.get(id)) as JobRow | undefined;
    return r ? toJob(r) : null;
  }

  /** Queue a job. */
  async function createMacJob(job: {
    kind: MacJobKind;
    sessionId: string | null;
    todoRef: string | null;
    label: string;
    needs: MacJobNeeds;
    spec: Record<string, unknown>;
  }): Promise<MacJob> {
    const id = randomUUID();
    await jobInsert.run({
      id,
      kind: job.kind,
      sessionId: job.sessionId,
      todoRef: job.todoRef,
      label: job.label,
      needs: JSON.stringify(job.needs),
      spec: JSON.stringify(job.spec),
    });
    return (await getMacJob(id))!;
  }

  /**
   * Change a job; only the fields named. With a guard, only while the job is
   * in the state it names: null when it was not, so the caller acts only on a
   * change that landed (AFK-654).
   */
  async function updateMacJob(id: string, patch: MacJobPatch, guard?: MacJobGuard): Promise<MacJob | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as [keyof MacJobPatch, string][]) {
      if (!(key in patch)) continue;
      const v = patch[key];
      sets.push(`${column} = ?`);
      values.push(key === "result" ? (v == null ? null : JSON.stringify(v)) : (v ?? null));
    }
    const where = `WHERE id = ?${guard ? GUARD_SQL[guard] : ""}`;
    if (sets.length > 0) {
      const changed = (await db.prepare(`UPDATE mac_jobs SET ${sets.join(", ")} ${where}`).run(...values, id)).changes;
      if (guard && changed === 0) return null;
    } else if (guard && !(await db.prepare(`SELECT 1 FROM mac_jobs ${where}`).get(id))) return null;
    return getMacJob(id);
  }

  /**
   * Hand a job to its Mac, once: whichever poll gets here first takes it, so
   * two polls at the same moment never both run it.
   */
  async function dispatchMacJob(id: string, macId: string): Promise<MacJob | null> {
    return (await dispatch.run(id, macId)).changes > 0 ? getMacJob(id) : null;
  }

  /** Every job queued, running or leased, in the order they were asked for. */
  async function liveMacJobs(): Promise<MacJob[]> {
    return ((await jobsLive.all()) as JobRow[]).map(toJob);
  }

  async function macJobsOfSession(sessionId: string): Promise<MacJob[]> {
    return ((await jobsOfSession.all(sessionId)) as JobRow[]).map(toJob);
  }

  /** The jobs that ended since a time, newest first. */
  async function macJobsEndedSince(since: string, limit = 50): Promise<MacJob[]> {
    return ((await jobsEndedSince.all(since, limit)) as JobRow[]).map(toJob);
  }

  /**
   * Of these job ids, the builds and tests on this Mac whose files no session
   * can name any more (AFK-872). An id with no row here is never named: it is
   * another board's, or pruned, and left to the Mac's own age rule.
   */
  async function macJobsUnnamed(macId: string, ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    return ((await jobsUnnamed.all(JSON.stringify(ids), macId)) as { id: string }[]).map((r) => r.id);
  }

  /** Drop the jobs that ended before a time. */
  async function pruneMacJobs(before: string): Promise<number> {
    return (await prune.run(before)).changes;
  }

  return {
    getMac,
    listMacs,
    addMac,
    reportMac,
    touchMac,
    setMacDraining,
    forgetMac,
    listDeviceClients,
    setDeviceClient,
    getMacJob,
    createMacJob,
    updateMacJob,
    dispatchMacJob,
    liveMacJobs,
    macJobsOfSession,
    macJobsEndedSince,
    macJobsUnnamed,
    pruneMacJobs,
  };
}
