import type { AlertReading } from "./store/alert-poll";
import type { ReplicationSlot } from "./store/replication-slots";

/**
 * Whether afk-pg's replicas stream from the primary (AFK-14059). A replica
 * that can't reach the primary keeps up from the archive, so nothing reads
 * wrong but its slot: on 13 Dec 2026 Dev Squad's replica stopped streaming
 * after a node upgrade, and the primary kept its WAL for the slot for 31
 * hours until the WAL disk's alert woke the ops manager at 80%.
 *
 * The hub's afk-pg disk sweep (`hub-pg-disk.ts`) reads the primary's
 * replication slots through the board's own connection at each tick, and
 * its readings carry this one as the group {@link HUB_PG_STREAM_GROUP_KEY}
 * on the `hub_pg_disk` source:
 * bad once a replica's slot has been inactive for
 * {@link HUB_PG_STREAM_STOPPED_MS}, by Postgres's own `inactive_since`, so a
 * new leader or a restart reads the same time. A slot past
 * `max_slot_wal_keep_size` (the chart's cap) is invalidated, and stays
 * inactive until it is dropped and CloudNativePG makes it again, which on a
 * kind copy the operator did for a lost slot only once the Cluster changed,
 * so it reads bad too. With one
 * instance there is no slot, and no group. A read that keeps failing reads
 * bad once {@link HUB_PG_SILENT_MS} has passed since the last answer.
 */

export const HUB_PG_STREAM_GROUP_KEY = "hub-pg-disk:stream";
/** How long a replica's slot may sit inactive before it reads bad. */
export const HUB_PG_STREAM_STOPPED_MS = 15 * 60_000;
/** How long the hub's afk-pg readings, the disk reader's and the slots', may go unanswered before the silence reads bad; `hub-pg-disk.ts` takes it as HUB_PG_DISK_SILENT_MS. */
export const HUB_PG_SILENT_MS = 30 * 60_000;

/** What the sweep keeps: since when it has run, the slots at their last answer, and why the last read failed. */
export interface HubPgStreamState {
  startedAt: string;
  last: { slots: ReplicationSlot[]; at: string } | null;
  error: string | null;
}

const hub = globalThis as unknown as { __afkHubPgStream?: HubPgStreamState };

/** The sweep's state; null before it has run. */
export const hubPgStream = (): HubPgStreamState | null => hub.__afkHubPgStream ?? null;

/** Read the primary's replica slots once and keep them; a failed read keeps the last answer, to read as silence once that is old. */
export async function readHubPgStream(read: () => Promise<ReplicationSlot[]>, now = new Date()): Promise<HubPgStreamState> {
  const state: HubPgStreamState = hub.__afkHubPgStream ?? { startedAt: now.toISOString(), last: null, error: null };
  try {
    state.last = { slots: await read(), at: now.toISOString() };
    state.error = null;
  } catch (e) {
    state.error = e instanceof Error ? e.message : String(e);
  }
  hub.__afkHubPgStream = state;
  return state;
}

/** CloudNativePG names a replica's slot `_cnpg_` and the instance's name, its dashes as underscores. */
export const slotInstance = (slot: string) => slot.replace(/^_cnpg_/, "").replace(/_/g, "-");

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

const RUNBOOK =
  "A replica of afk-pg that isn't streaming from the primary keeps up from the archive, one segment at a time, so it can still be promoted but a failover loses more. While its slot is valid the primary keeps every WAL segment it hasn't read: with more than one instance the chart caps that at `max_slot_wal_keep_size` (templates/postgres.yaml), past which the slot is lost (`walStatus` lost, `invalidationReason` wal_removed) and the primary's WAL disk stops growing for it. " +
  "Read why it can't stream in afk-pg's own log (`read_hub_log`, pod `afk-pg`, grep `primary server`): a connection to afk-pg-rw that times out is dropped on the way (a NetworkPolicy, or the network between the two instances' nodes), one refused or failing authentication is afk-pg's own. Read the replica's own state through `query_history` (`pg_last_wal_receive_lsn()` against `pg_last_wal_replay_lsn()`). " +
  "A slot that reads lost stays lost once the replica can reach the primary again: the replica fails on it ('can no longer access replication slot') and stays on the archive. CloudNativePG 1.30 does not drop it, and did not make a dropped one again until Cluster afk-pg changed (read on a kind copy, AFK-14059): so drop the lost slot on the primary while it is inactive, then change Cluster afk-pg (an annotation will do), and the operator makes it again within seconds. Where the network itself is at fault, making the replica again (deleting its pod, so CloudNativePG makes it with a new address) or the network's own fix comes first. afk's declared tools do each as an identity that can do that one act, on the hub's step, which the ops manager alone calls and each call on the user's yes (deploy/cluster-base/pg-replica-tools.yaml, AFK-14112): restart-pg-replica deletes a replica's pod, never the primary's, and remake-pg-slot drops an inactive slot and makes it again by turning Cluster afk-pg's HA replication slots off and on, which is also the change to the Cluster. Each act goes by the route this installation's Ops policy gives it, and where neither tool is declared each is a person's act. Once the replica streams, its slot reads active and this group comes back.";

const SILENT_RUNBOOK =
  "The hub's leader reads the primary's replication slots (`pg_replication_slots`) through the board's own connection at each afk-pg disk sweep, every 5 minutes. `error` says why the last read failed: a store that doesn't answer reads in the hub's own alerts too, and a missing column means afk-pg runs a Postgres older than 17. Until it reads, nobody knows whether afk-pg's replicas stream.";

/** The slots inactive for {@link HUB_PG_STREAM_STOPPED_MS} or longer at `now`. */
function stoppedSlots(slots: ReplicationSlot[], now: Date): ReplicationSlot[] {
  return slots.filter((s) => !s.active && s.inactiveSince !== null && now.getTime() - Date.parse(s.inactiveSince) >= HUB_PG_STREAM_STOPPED_MS);
}

/** The group's label: how many replicas stream, or which have stopped and since the first of them stopped. */
function streamLabel(slots: ReplicationSlot[], stopped: ReplicationSlot[]): string {
  if (stopped.length === 0) return `afk-pg's ${slots.length === 1 ? "replica streams" : `${slots.length} replicas stream`} from the primary`;
  const since = stopped.map((s) => s.inactiveSince!).sort()[0];
  return `afk-pg's ${stopped.length === 1 ? "replica" : "replicas"} ${stopped.map((s) => slotInstance(s.name)).join(" and ")} not streaming since ${utc(since)}`;
}

/** The group's reading where the slots went unread: bad from {@link HUB_PG_SILENT_MS} after the last answer, or after the sweep began where none came. */
function silentReading(state: HubPgStreamState, now: Date): AlertReading | null {
  const since = state.last?.at ?? state.startedAt;
  if (now.getTime() - Date.parse(since) < HUB_PG_SILENT_MS) return null;
  return {
    groupKey: HUB_PG_STREAM_GROUP_KEY,
    label: `afk-pg's replication slots unread since ${utc(since)}`,
    bad: true,
    details: { lastReadAt: state.last?.at ?? null, error: state.error, runbook: SILENT_RUNBOOK },
  };
}

/** The group's reading: bad once a replica's slot has been inactive too long, or the slots unread too long; null with no replica's slot, or before the sweep has had its time. */
export function hubPgStreamReading(state: HubPgStreamState | null = hubPgStream(), now: Date = new Date()): AlertReading | null {
  if (!state) return null;
  const last = state.last;
  if (!last || now.getTime() - Date.parse(last.at) > HUB_PG_SILENT_MS) return silentReading(state, now);
  if (last.slots.length === 0) return null;
  const stopped = stoppedSlots(last.slots, now);
  return {
    groupKey: HUB_PG_STREAM_GROUP_KEY,
    label: streamLabel(last.slots, stopped),
    bad: stopped.length > 0,
    details: {
      slots: last.slots.map((s) => ({ instance: slotInstance(s.name), ...s })),
      thresholdMinutes: HUB_PG_STREAM_STOPPED_MS / 60_000,
      readAt: last.at,
      runbook: RUNBOOK,
    },
  };
}
