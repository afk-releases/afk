import { type AlertGroupStateRow, type AlertReading, type AlertSourceRow } from "./store/alert-poll";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading } from "./store/bound/alert-poll";
import { credentialsForProductJob } from "./store/bound/credentials";
import { getProduct, listProducts } from "./store/bound/products";
import { getSession, lastTurnEnded, sessionFailedSince } from "./store/bound/sessions";
import { uncleanServerEnds } from "./store/bound/server-readings";
import { collectGrafanaAlerts, readGrafanaCredentials } from "./alert-collectors/grafana";
import { collectHealthchecksState, readHealthchecksCredentials } from "./alert-collectors/healthchecks";
import { collectUptimeRobotState, readUptimeRobotCredentials } from "./alert-collectors/uptimerobot";
import { readCredentialValuesAsJob } from "./credential-files";
import { grafanaUrlRefusal } from "./alert-collectors/address";
import { afkOwnHosts } from "./guardrails/research-fetch";
import { afkOrigin } from "./afk-url";
import { tellOpsManager as tellOps, type OpsSaid, type OpsTold } from "./ops-tell";
import { type Product } from "./domain/products";
import { isLiveStatus } from "./domain/sessions";
import { alertWords } from "./wakes";
import { episodeWorked, needsWake, recoveryHearer, toldOfRecoveredBad, turnHeardEnds, wakeLost, wakeState } from "./alert-poll-logic";
import { UNCLEAN_GROUP_KEY, UNCLEAN_MS, WRITE_MS } from "./server-readings";
import type { ClockSpec } from "./clock";
import { buildkitDiskReadings, cellDiskReadings, hubZotDiskReadings } from "./cells/registry-disk";
import { hubBuildFailureReadings } from "./cells/hub-build-failures";
import { hubPgReadings } from "./hub-pg-disk";
import { hubBackupsReadings } from "./hub-backups";
import { isOpenBaoOutage } from "./openbao";
import { openBaoOut } from "./openbao-watch";
import { log } from "./log";
import { holdsHubWide, isHubWideKind } from "./ops-home";
export { ALERT_PERSISTENCE_MS, isPersistentBad, needsWake, recoveryHearer, wakeLost, wakeState } from "./alert-poll-logic";

/**
 * The ops manager's alert poll (AFK-350): an eighth clock in
 * `instrumentation.ts`'s shape, reading what is firing from each product's
 * configured sources, deduping by alert group, and waking `ops_manager`
 * only once a bad reading has held past a transient.
 *
 * **Five minutes** — the order of magnitude Grafana's own rule evaluation
 * and the notification policy's group-wait already run at, per the
 * externalsecret-notifications.yaml in a client's platform repo: frequent enough
 * that a real outage is caught within one cycle of Grafana noticing it
 * itself, infrequent enough that three external APIs are not hammered for
 * no reason.
 *
 * The persistence threshold itself (`ALERT_PERSISTENCE_MS`, `isPersistentBad`,
 * `needsWake`) lives in `alert-poll-logic.ts` — pure, and imported here and
 * by `read_alerts` (`tools/ops-manager.ts`) alike, so the two never drift and
 * neither has to import the other.
 */
export const ALERT_POLL_SWEEP_MS = 5 * 60 * 1000;

/**
 * A source's own connectivity, as one more group per source rather than a
 * third code path — "monitoring health is its own reading" applies to "can
 * afk even reach this source" exactly as it applies to any alert rule.
 */
export const COLLECTOR_HEALTH_GROUP_KEY = "__collector__";

/** The kinds afk reads from its own records, with no credential (AFK-900, AFK-1813, AFK-2140, AFK-2259, AFK-1728, AFK-2740, AFK-3957, AFK-2877, AFK-4830, AFK-5072, AFK-6687, AFK-5351). */
export const OWN_KINDS = ["vm_disk", "cell_disk", "build_failures", "gateway_behind", "docs_export", "hub_pg_disk", "hub_server", "place_down", "throwaway_sweep", "hub_backups", "gateway_memory", "agent_restarts", "webhook_path"] as const;
type OwnKind = (typeof OWN_KINDS)[number];
export const isOwnKind = (kind: AlertSourceRow["kind"]): kind is OwnKind => (OWN_KINDS as readonly string[]).includes(kind);

/** The one variable each kind of source is read with; afk's own kinds are read with none. */
export const ALERT_SOURCE_ENV_VAR: Record<Exclude<AlertSourceRow["kind"], OwnKind>, string> = {
  grafana: "GRAFANA_API_TOKEN",
  healthchecks: "HEALTHCHECKS_API_KEY",
  uptimerobot: "UPTIMEROBOT_API_KEY",
};

/** Grafana's base URL, on the product's Credentials card beside its token (AFK-2877). */
export const GRAFANA_URL_VAR = "GRAFANA_URL";

/**
 * Which of `envVars` the product's Credentials card holds for the alert
 * poll or the ops manager, by the job that reads each: the poll's first.
 */
async function cardCredentials(productId: string, envVars: string[]) {
  const found = new Map<string, { job: "alert_poll" | "ops_manager"; credential: Awaited<ReturnType<typeof credentialsForProductJob>>[number] }>();
  for (const job of ["alert_poll", "ops_manager"] as const) {
    for (const credential of await credentialsForProductJob(productId, job)) {
      if (envVars.includes(credential.envVar) && !found.has(credential.envVar)) found.set(credential.envVar, { job, credential });
    }
  }
  return found;
}

/** Whether the product's Credentials card holds `envVar` for the alert poll or the ops manager, its value unread. */
export async function cardHolds(productId: string, envVar: string): Promise<boolean> {
  return (await cardCredentials(productId, [envVar])).has(envVar);
}

/** The values of `envVars` the product's card holds for the alert poll or the ops manager, each read as the job it reaches. */
export async function readCardValues(productId: string, envVars: string[]): Promise<Record<string, string>> {
  const found = await cardCredentials(productId, envVars);
  if (found.size === 0) return {};
  const product = await getProduct(productId);
  const out: Record<string, string> = {};
  for (const { job, credential } of found.values()) {
    Object.assign(out, await readCredentialValuesAsJob([credential], { productId, clientId: product?.clientId ?? "", job }));
  }
  return out;
}

/** afk's own hosts, where a source's address may never point. */
export function ownHosts(): string[] {
  return afkOwnHosts([afkOrigin(), process.env.AFK_URL]);
}

/**
 * A source's key, from its product's own credentials (AFK-384): the one
 * named by `ALERT_SOURCE_ENV_VAR` that reaches afk's alert poll, else the
 * one that reaches the ops manager, pasted on the product's Credentials card
 * or inherited from its client's. A key ticked for the poll alone is handed
 * to no session (AFK-1934). Never the
 * server's own environment — a hub's is its chart's, which no one adds a
 * key to, and a process-wide key would be one account for every product. Absent, the source is skipped; present but
 * unreadable, this throws, and the source reads as unreachable.
 */
async function alertSourceEnv(source: AlertSourceRow): Promise<Record<string, string>> {
  if (isOwnKind(source.kind)) return {};
  const envVar = ALERT_SOURCE_ENV_VAR[source.kind];
  // Grafana's address is read from the card at every poll, beside its token (AFK-2877).
  return readCardValues(source.productId, source.kind === "grafana" ? [envVar, GRAFANA_URL_VAR] : [envVar]);
}

async function collectForSource(
  source: AlertSourceRow,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
  refuseAddress: (url: string) => Promise<string | null> = (url) => grafanaUrlRefusal(url, ownHosts()),
): Promise<AlertReading[] | null> {
  switch (source.kind) {
    case "grafana": {
      // The card's GRAFANA_URL, else the base URL a person set through the route; checked again before every fetch (AFK-2877).
      const creds = readGrafanaCredentials(env[GRAFANA_URL_VAR] ?? source.baseUrl, env);
      if (!creds) return null;
      const refused = await refuseAddress(creds.baseUrl);
      if (refused) throw new Error(`Grafana's address is refused: ${refused}`);
      return collectGrafanaAlerts(creds, source.filter, fetchImpl);
    }
    case "healthchecks": {
      const creds = readHealthchecksCredentials(env);
      return creds ? collectHealthchecksState(creds, source.filter, fetchImpl) : null;
    }
    case "uptimerobot": {
      const creds = readUptimeRobotCredentials(env);
      // A source tied to a place reads a paused check, and a filter left with none, as bad (AFK-9062).
      return creds ? collectUptimeRobotState(creds, source.filter, fetchImpl, { placed: source.place !== null, label: source.label }) : null;
    }
    case "vm_disk":
      // Colima's VM is gone (AFK-2282): a stored source reads nothing.
      return null;
    case "cell_disk": {
      // What each cell's agent last said of its Zot's disk and its BuildKits' (AFK-6222), and the hub's own Zot's sweep (AFK-1817); null while none has, when there is nothing to say.
      const { listCells } = await import("./store/bound/cells");
      const cells = await listCells();
      const readings = [...cellDiskReadings(cells), ...buildkitDiskReadings(cells), ...hubZotDiskReadings()];
      return readings.length > 0 ? readings : null;
    }
    case "build_failures": {
      // Each toolchain and release train's newest key, from its builds; null while nothing has built.
      const readings = await hubBuildFailureReadings();
      return readings.length > 0 ? readings : null;
    }
    case "gateway_behind": {
      // Each gateway cell's agent against the orders this process sent it, and those it already has a group for, then each cell's gateway config size (AFK-6374); null while none says.
      const { listCells } = await import("./store/bound/cells");
      const { cellGateway } = await import("./cells/sessions");
      const { gatewayBehindReadings } = await import("./cells/gateway-applied");
      const { gatewayConfigReadings } = await import("./cells/gateway-config");
      const groups = (await listAlertGroupStates(source.productId)).filter((g) => g.sourceId === source.id && g.groupKey !== COLLECTOR_HEALTH_GROUP_KEY);
      const known = new Set(groups.map((g) => g.groupKey));
      const bad = new Set(groups.filter((g) => g.state === "bad").map((g) => g.groupKey));
      const cells = await listCells();
      const readings = [...gatewayBehindReadings(cells, (id) => cellGateway(id) !== null, known), ...gatewayConfigReadings(cells, (key) => bad.has(key))];
      return readings.length > 0 ? readings : null;
    }
    case "gateway_memory": {
      // Each cell's gateway replicas' memory and OOM kills as its agent last reported them (AFK-6687); null while none has.
      const { listCells } = await import("./store/bound/cells");
      const { gatewayMemoryReadings } = await import("./cells/gateway-memory");
      const readings = gatewayMemoryReadings(await listCells());
      return readings.length > 0 ? readings : null;
    }
    case "agent_restarts": {
      // Each cell's agent's restarts as its last hello read its own pod (AFK-5351), a bad group held bad while a start sits in its window (AFK-12621); null while none has.
      const { listCells } = await import("./store/bound/cells");
      const { agentRestartsReadings } = await import("./cells/agent-restarts");
      const bad = new Set((await listAlertGroupStates(source.productId)).filter((g) => g.sourceId === source.id && g.state === "bad").map((g) => g.groupKey));
      const readings = agentRestartsReadings(await listCells(), (key) => bad.has(key));
      return readings.length > 0 ? readings : null;
    }
    case "webhook_path": {
      // Each cell's webhook path as its agent's last dry run read it (AFK-10973); null while none has.
      const { listCells } = await import("./store/bound/cells");
      const { webhookPathReadings } = await import("./cells/webhook-path");
      const readings = webhookPathReadings(await listCells());
      return readings.length > 0 ? readings : null;
    }
    case "docs_export": {
      // Each of the product's repos whose docs export has landed or been refused; null while none has.
      const { docsExportReadings } = await import("./docs-export-alert");
      const readings = await docsExportReadings(source.productId, new Date());
      return readings.length > 0 ? readings : null;
    }
    case "hub_pg_disk": {
      // The hub's afk-pg volumes as its sweep last read them, or the reader's silence, and whether its replicas stream (AFK-14059); null before the sweep has run here.
      const readings = hubPgReadings();
      return readings.length > 0 ? readings : null;
    }
    case "hub_backups": {
      // afk-pg's base backups and OpenBao's snapshots as their sweep last read them, or the reader's silence; null before the sweep has run here.
      const readings = hubBackupsReadings();
      return readings.length > 0 ? readings : null;
    }
    case "place_down": {
      // Each probed serving place's run of failed minutes, as the probe clock kept it (AFK-2877).
      const { placeDownReadings } = await import("./watched-places");
      const { platformOpsWorld, readOpsPolicy } = await import("./ops-wakes");
      const { listPlaceProbes } = await import("./store/bound/place-readings");
      const policy = await readOpsPolicy(source.productId, platformOpsWorld);
      if (policy.status !== "accepted") return null;
      return placeDownReadings(policy.schedule, await listPlaceProbes(source.productId));
    }
    case "throwaway_sweep": {
      // Each declared terraform-throwaway's steps with a sweep in its record (AFK-4830); null while none has swept.
      const { throwawaySweepReadings } = await import("./throwaway-sweep-alert");
      const readings = await throwawaySweepReadings(source.productId);
      return readings.length > 0 ? readings : null;
    }
    case "hub_server": {
      // The hub's server processes as each last wrote itself, from the store, so the standby's are read too (AFK-3957).
      const { collectHubServer } = await import("./hub-server-collector");
      const readings = await collectHubServer();
      return readings.length > 0 ? readings : null;
    }
    default: {
      // A kind a later release added, read during a roll: skipped as unread, never thrown on.
      const later: never = source.kind;
      void later;
      return null;
    }
  }
}

/** The live `collect`: a source read with its product's own key. */
export async function collectFromCredentials(
  source: AlertSourceRow,
  fetchImpl: typeof fetch = fetch,
): Promise<AlertReading[] | null> {
  return collectForSource(source, await alertSourceEnv(source), fetchImpl);
}

/** The alert poll's words, as `SessionManager.tell` takes them. */
export type AlertSaid = OpsSaid;

/** What the one door made of the alert poll's words (AFK-4671), as `OpsTold` reads it. */
export type AlertTold = OpsTold;

/** One source read with the card's values handed in, for the suite: what reaches the collector's fetch, and from where. */
export async function collectWith(
  source: AlertSourceRow,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
  refuseAddress: (url: string) => Promise<string | null>,
): Promise<AlertReading[] | null> {
  return collectForSource(source, env, fetchImpl, refuseAddress);
}

/** What a tick needs of the world beyond pure functions — the suite scripts every one of these. */
export interface AlertPollWorld {
  listActiveProducts: () => Promise<Product[]>;
  listAlertSources: (productId: string) => Promise<AlertSourceRow[]>;
  listAlertGroupStates: (productId: string) => Promise<AlertGroupStateRow[]>;
  recordAlertReading: (sourceId: number, reading: AlertReading) => Promise<AlertGroupStateRow>;
  markAlertGroupWoken: (id: number, state: AlertGroupStateRow["state"], at: string, sessionId: string | null) => void | Promise<void>;
  /** Whether a session a wake started is no longer live: ended, errored, or gone from the store (AFK-4468). Absent, none ever ends. */
  sessionEnded?: (sessionId: string) => Promise<boolean>;
  /** When a session started; null where the store no longer holds it (AFK-11509). Absent, no start is read. */
  sessionStarted?: (sessionId: string) => Promise<string | null>;
  /** The last write of each unclean end of the hub's server found at or after `sinceIso` (AFK-11509). Absent, none is read. */
  uncleanEndsSince?: (sinceIso: string) => Promise<string[]>;
  /** When a session last ended a turn; null where it ended none (AFK-13281). Absent, no turn end is read. */
  lastTurnEnded?: (sessionId: string) => Promise<string | null>;
  /** Whether any session went to `error` or lost its runner at or after `sinceIso` (AFK-13281). Absent, none is read. */
  sessionFailedSince?: (sinceIso: string) => Promise<boolean>;
  /** Null means "no credential configured for this source" — skip it, silently, this tick. Throws mean the source itself is unreachable. */
  collect: (source: AlertSourceRow) => Promise<AlertReading[] | null>;
  /**
   * Words to the product's ops manager through the one door (AFK-2018):
   * told to its live session, held for that session's turn end where it is
   * finishing, else woken with them. `say` is handed the session it tells,
   * or null for a wake, and returns null where nothing is due by then;
   * `settled` hears what the words came to, a held run's too. `prefer`
   * names the session told first whatever its context, while it is live
   * (AFK-8902).
   */
  tell: (
    productId: string,
    say: (liveSessionId: string | null) => Promise<AlertSaid | null>,
    settled: (r: Exclude<AlertTold, { held: true }>) => Promise<void>,
    prefer?: string,
  ) => Promise<AlertTold>;
  /** Whether OpenBao read sealed or unreachable at the watch's last reading (AFK-768). Absent, it is never out. */
  openBaoOut?: () => boolean;
}

/**
 * The ops manager's door for the poll, under one hold key per session
 * (`alert-poll`): a tick while the session finishes adds no second run, and
 * the one run re-reads what is due when it says it. Recoveries for a
 * preferred session go under a key of their own (AFK-8902), since the door
 * keeps only the first run held under a key.
 */
export async function tellOpsManager(
  productId: string,
  say: (liveSessionId: string | null) => Promise<AlertSaid | null>,
  settled: (r: Exclude<AlertTold, { held: true }>) => Promise<void>,
  prefer?: string,
): Promise<AlertTold> {
  return await tellOps(productId, { key: prefer ? `alert-poll:${prefer}` : "alert-poll", label: "Alert", prefer }, say, settled);
}

const managerWorld: AlertPollWorld = {
  listActiveProducts: async () => await listProducts("active"),
  listAlertSources,
  listAlertGroupStates,
  recordAlertReading,
  markAlertGroupWoken,
  sessionEnded: async (sessionId) => {
    const session = await getSession(sessionId);
    return !session || !isLiveStatus(session.status);
  },
  sessionStarted: async (sessionId) => (await getSession(sessionId))?.createdAt ?? null,
  uncleanEndsSince: async (sinceIso) => (await uncleanServerEnds(sinceIso)).flatMap((r) => (r.unclean ? [r.unclean.lastAt] : [])),
  lastTurnEnded,
  sessionFailedSince,
  collect: async (source) => await collectFromCredentials(source),
  tell: tellOpsManager,
  openBaoOut: () => openBaoOut(),
};

/**
 * A collector's failure as its `__collector__` reading's details (AFK-632).
 * Every collector calls `fetch`, and undici rejects a network failure with
 * the bare message `fetch failed`, putting what actually failed on `cause`:
 * `ENOTFOUND`, `ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`, a TLS error, or an
 * `AggregateError` of one attempt per address. That is what tells this Mac's
 * network apart from the provider's edge, so it is kept beside the message.
 */
export function describeCollectorError(e: unknown): Record<string, unknown> {
  if (!(e instanceof Error)) return { error: String(e) };
  const details: Record<string, unknown> = { error: e.message };
  if (e.cause instanceof Error) details.cause = describeCause(e.cause);
  else if (e.cause !== undefined) details.cause = { message: String(e.cause) };
  return details;
}

function describeCause(cause: Error): Record<string, unknown> {
  const { code, address, port } = cause as Error & { code?: unknown; address?: unknown; port?: unknown };
  const out: Record<string, unknown> = { message: cause.message };
  if (code !== undefined) out.code = code;
  if (address !== undefined) out.address = address;
  if (port !== undefined) out.port = port;
  if (cause instanceof AggregateError) {
    out.errors = cause.errors.map((inner: unknown) =>
      inner instanceof Error ? describeCause(inner) : { message: String(inner) },
    );
  }
  return out;
}

/**
 * Poll one source and record every reading. A reading list that does not
 * already carry the source's own health as one of its groups gets one
 * appended, clean — so a source that answers normally always clears
 * whatever `__collector__` mark an earlier failed poll may have left.
 */
async function pollSource(
  source: AlertSourceRow,
  world: AlertPollWorld,
  log: (msg: string) => void,
): Promise<"out" | void> {
  let readings: AlertReading[] | null;
  try {
    readings = await world.collect(source);
  } catch (e) {
    // Its key is in OpenBao, and OpenBao is out: the source is not at fault (AFK-768).
    if (isOpenBaoOutage(e)) return "out";
    readings = [
      {
        groupKey: COLLECTOR_HEALTH_GROUP_KEY,
        label: `${source.label}: unreachable`,
        bad: true,
        details: describeCollectorError(e),
      },
    ];
  }
  if (readings === null) {
    log(`${source.kind} source "${source.label}": ${isOwnKind(source.kind) ? "no reading yet" : "no credential configured"}, skipping`);
    return;
  }
  if (!readings.some((r) => r.groupKey === COLLECTOR_HEALTH_GROUP_KEY)) {
    readings = [...readings, { groupKey: COLLECTOR_HEALTH_GROUP_KEY, label: `${source.label}: reachable`, bad: false }];
  }
  for (const reading of readings) {
    await world.recordAlertReading(source.id, reading);
  }
}

/**
 * One tick: poll every enabled source on every product with the ops manager
 * on, then tell the ops manager of every group that needs it, however many
 * of its groups changed, since it reads the whole of its current state
 * (`read_alerts`): one word for each live session told of a bad that has
 * recovered, and one for the rest (AFK-8902). A recovery of the hub's
 * unclean end whose bad's session has ended, having started after the
 * episode's last unclean end, goes untold and is marked heard, since that
 * session worked all of it (`workedRecoveries`, AFK-11509). Since
 * AFK-4671 the word goes through the one door (`tellProduct`): a live
 * session of the role is told, the first the door finds where several are,
 * and hears at its next tool round; a finishing one hears at its turn end;
 * with none live the role is woken with the words. A refusal leaves the
 * groups' `lastWokenState` untouched, so the next tick retries rather than
 * losing the change.
 *
 * A word counts as delivered only once the session that heard it reads the
 * alerts (AFK-4468): each mark keeps that session, which `read_alerts`
 * clears, and a group whose session ended with it still set was never told,
 * so it joins the next word (`wakeLost`, `wakeState`).
 *
 * A hub-wide source (`ops-home.ts`) is read only on a product that may hold
 * it now, so one placed while the installation had a single client stops
 * reaching that client's ops manager once a second client's product is
 * active (AFK-13422).
 *
 * A product without the ops manager switched on is skipped before it is
 * polled at all, not polled and then discarded at the wake — the same
 * "should not run for such a product at all" AFK-334 gave AFK-343's
 * ceiling-reached wake.
 *
 * **While OpenBao is out the tick is skipped** (AFK-768): every source's key
 * is read from it, so each would read as unreachable through no fault of
 * its own, and no ops manager could be woken anyway. Its groups stay as
 * they were, and the Inbox's OpenBao alert tells the user. An outage the
 * watch has not seen yet ends the tick at the first source that meets it.
 */
export async function sweepAlertPoll(
  now: Date = new Date(),
  world: AlertPollWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  if (world.openBaoOut?.()) {
    log("alert poll: OpenBao is out, so this tick reads nothing and wakes no one");
    return;
  }
  const active = await world.listActiveProducts();
  for (const product of active) {
    if (!product.rolesOn.includes("ops_manager")) continue;
    const hubWide = holdsHubWide(product, active);
    const sources = (await world.listAlertSources(product.id)).filter((s) => s.enabled && (hubWide || !isHubWideKind(s.kind)));
    if (sources.length === 0) continue;

    for (const source of sources) {
      if ((await pollSource(source, world, log)) === "out") {
        log(`alert poll: OpenBao is out (reading ${source.label}), so the rest of this tick is skipped`);
        return;
      }
    }

    await tellDue(product, world, log, now);
  }
}

/**
 * Tell the product's due groups: one word for each session told of a bad
 * that has recovered, and one for the rest (AFK-8902). A recovery an ended
 * session already worked is marked heard first, with no word (AFK-11509),
 * so a run held for a turn end re-reads it as told.
 */
async function tellDue(product: Product, world: AlertPollWorld, log: (msg: string) => void, now: Date): Promise<void> {
  const due = await dueGroups(product.id, world, now);
  const worked = await workedRecoveries(due, world);
  for (const d of worked) await world.markAlertGroupWoken(d.row.id, "ok", now.toISOString(), null);
  if (worked.length > 0) log(`alert poll: ${product.name}'s unclean-end recovery goes untold, since the ended session told of its bad worked it to its last unclean end`);
  const hearers = new Set(due.filter((d) => !worked.includes(d)).map((d) => d.hearer));
  for (const hearer of hearers) await tellProduct(product, world, log, { now, hearer });
}

/** A group the poll owes the ops manager, and the state it tells: needing a wake, or sent again after a lost one. */
interface DueGroup {
  row: AlertGroupStateRow;
  lost: boolean;
  state: AlertGroupStateRow["state"];
  /** The session told first whatever its context, or null for the role's usual route (`recoveryHearer`, AFK-8902). */
  hearer: string | null;
}

/** One word of a tick: its time, and the session its recoveries prefer, or null for the rest (AFK-8902). */
interface Word {
  now: Date;
  hearer: string | null;
}

/** The product's groups due to be told at `now`: each that needs a wake, and each whose wake was lost (AFK-4468). */
async function dueGroups(productId: string, world: AlertPollWorld, now: Date): Promise<DueGroup[]> {
  const groups = await world.listAlertGroupStates(productId);
  const ended = new Set<string>();
  await readEnded(world, groups.map((g) => g.wokenSessionId), ended);
  const due = groups
    .map((row) => ({ row, lost: wakeLost(row, (id) => ended.has(id)) }))
    .filter(({ row, lost }) => lost || needsWake(row, now));
  // The session told of each recovered bad, read only where that recovery is due.
  await readEnded(world, due.map(({ row }) => toldOfRecoveredBad(row)), ended);
  return due.map(({ row, lost }) => ({ row, lost, state: wakeState(row, now, lost), hearer: recoveryHearer(row, lost, (id) => ended.has(id)) }));
}

/**
 * The due recoveries of the hub's unclean end the session told of the bad
 * already worked (AFK-11509): not sent again after a lost wake, told to a
 * session that has since ended (no `hearer` where `recoveryHearer` found one
 * told), and that session either started after the episode's last unclean
 * end (`episodeWorked`), or ended its last turn once that end could be read
 * with no session gone to `error` or a runner lost since the episode's first
 * end (`heardToTheEnd`, AFK-13281). A start the store no longer holds is
 * never worked.
 */
async function workedRecoveries(due: DueGroup[], world: AlertPollWorld): Promise<DueGroup[]> {
  const worked: DueGroup[] = [];
  for (const d of due) if (await workedBy(d, world)) worked.push(d);
  return worked;
}

/** Whether the ended session told of this recovery's bad worked the episode to its last unclean end. */
async function workedBy(d: DueGroup, world: AlertPollWorld): Promise<boolean> {
  const told = endedTeller(d);
  if (!told) return false;
  const episode = await episodeOf(d, told, world);
  if (!episode) return false;
  if (episodeWorked(episode.started, episode.ends, WRITE_MS)) return true;
  return await heardToTheEnd(told, episode.ends, world);
}

/**
 * When `told` started, and the last writes of the unclean ends found since
 * the earlier of that start less a write and the bad's tell less the hour
 * the group reads bad for, which holds every end the bad covered. Null where
 * the store no longer holds the start, or no end is read.
 */
async function episodeOf(d: DueGroup, told: string, world: AlertPollWorld): Promise<{ started: string; ends: string[] } | null> {
  const started = await world.sessionStarted?.(told);
  if (!started || !world.uncleanEndsSince) return null;
  const since = Math.min(Date.parse(started) - WRITE_MS, Date.parse(d.row.lastWokenAt ?? started) - UNCLEAN_MS);
  return { started, ends: await world.uncleanEndsSince(new Date(since).toISOString()) };
}

/** Whether `told` ended its last turn once the episode's last end could be read, and no session went to `error` or lost its runner since the first (AFK-13281). */
async function heardToTheEnd(told: string, ends: string[], world: AlertPollWorld): Promise<boolean> {
  if (!world.lastTurnEnded || !world.sessionFailedSince) return false;
  if (!turnHeardEnds(await world.lastTurnEnded(told), ends, WRITE_MS)) return false;
  return !(await world.sessionFailedSince(new Date(Math.min(...ends.map(Date.parse))).toISOString()));
}

/** The session told of a due recovery of the hub's unclean end, where its wake was not lost and the session has ended; null otherwise. */
function endedTeller(d: DueGroup): string | null {
  if (d.row.groupKey !== UNCLEAN_GROUP_KEY) return null;
  if (d.lost) return null;
  // A recovery whose bad's session is still live has that session as its hearer.
  if (d.hearer !== null) return null;
  return toldOfRecoveredBad(d.row);
}

/** Adds to `ended` each of `ids` not read yet whose session has ended. */
async function readEnded(world: AlertPollWorld, ids: (string | null)[], ended: Set<string>): Promise<void> {
  for (const id of new Set(ids)) {
    if (id === null || ended.has(id)) continue;
    if (await world.sessionEnded?.(id)) ended.add(id);
  }
}

/** The log line for a word told or woken: how many groups, how many sent again, and whether it was a recovery told to its bad's session. */
function saidLine(productName: string, told: boolean, due: DueGroup[], hearer: string | null): string {
  const resent = due.filter((d) => d.lost).length;
  const again = resent ? `, ${resent} again after a wake whose session ended unread` : "";
  const recovered = hearer ? ", recovered since the bad it was told" : "";
  return `alert poll: ${told ? "told the live" : "woke"} ops_manager on ${productName} for ${due.length} group(s)${again}${recovered}`;
}

/**
 * Say the due groups through the one door (AFK-4671). `say` reads them when
 * it runs, so a run held for a turn end says what stands then, and `settled`
 * marks exactly what that `say` said, once told or woken, with the session
 * that heard: `read_alerts` clears it, and a session that ends first leaves
 * them lost, to be said again (AFK-4468). A refusal marks nothing, so the
 * next tick tries again. Within the tick its time is the tick's; a held run
 * reads the clock. It says the due groups whose `hearer` is this word's:
 * recoveries preferring that session, or with none, the rest (AFK-8902).
 */
async function tellProduct(product: Product, world: AlertPollWorld, log: (msg: string) => void, word: Word): Promise<void> {
  const { now, hearer } = word;
  let ticking = true;
  let said: { due: DueGroup[]; at: Date } | null = null;
  const result = await world.tell(
    product.id,
    async () => {
      const at = ticking ? now : new Date();
      const due = (await dueGroups(product.id, world, at)).filter((d) => d.hearer === hearer);
      said = due.length > 0 ? { due, at } : null;
      if (!said) return null;
      return {
        message: alertWords(due.map((d) => ({ groupKey: d.row.groupKey, label: d.row.label, state: d.state, again: d.lost }))),
        event: { type: "alert_groups", payload: { groups: due.map((d) => ({ source: d.row.sourceId, groupKey: d.row.groupKey, state: d.state, again: d.lost })) } },
      };
    },
    async (r) => {
      const s: { due: DueGroup[]; at: Date } | null = said;
      said = null;
      if ("refused" in r) {
        // A start that failed after a wake marked: the session ended, so the wake is lost and goes again (AFK-4468).
        if (r.refused !== "start-failed") log(`alert poll: ${product.name} needs its ops manager told (${r.refused}) — retrying next tick`);
        return;
      }
      if (!s || !("told" in r || "woke" in r)) return;
      const sessionId = "told" in r ? r.told : r.woke;
      for (const d of s.due) await world.markAlertGroupWoken(d.row.id, d.state, s.at.toISOString(), sessionId);
      log(saidLine(product.name, "told" in r, s.due, hearer));
    },
    hearer ?? undefined,
  );
  ticking = false;
  if ("held" in result) log(`alert poll: ${product.name}'s ops manager is finishing, so its groups are said at its turn end`);
}

/**
 * The sweep's clock, started from `instrumentation.ts` beside the others. One
 * tick at a time (AFK-654): a source's fetch can run past the interval, and
 * two ticks reading the same `lastWokenState` would both wake.
 */
export const alertPollClock: ClockSpec = {
  name: "alert poll sweep",
  everyMs: ALERT_POLL_SWEEP_MS,
  tick: (now) => sweepAlertPoll(now, managerWorld, log.said("alert-poll-sweep")),
};
