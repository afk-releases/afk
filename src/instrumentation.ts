/**
 * Runs once as the server comes up, for what must run without waiting for a
 * browser to ask the platform something:
 *
 * - **The exec relay** (AFK-7713), first of all: every `execFile` the
 *   server makes runs in a small process forked now, before the heap grows,
 *   so no command's fork copies the server's page tables on its thread (see
 *   `lib/exec-relay.ts`).
 * - **Quiet diagnostic reports** (AFK-7200), next: every report the
 *   process asks for leaves out the network (see `lib/quiet-report.ts`).
 * - **Nothing at all, on a store that moved** (AFK-3354): where the switch's
 *   moved mark names a hub this server isn't, it stays up but inert, and the
 *   proxy answers every request 503 (see `lib/moved-mark.ts`).
 * - **The session boot sweep** (TODO-56), so a session row a prior lifetime
 *   left `running` or `idle` reads honestly rather than claiming to be live
 *   forever (see `lib/session-boot-sweep.ts`).
 * - **The clocks** (AFK-1102): every recurring sweep, each a spec beside its
 *   tick and listed in `lib/clocks.ts`. `lib/clock.ts` starts each, keeps it
 *   to one tick at a time across bundle copies, starts it once however often
 *   this runs, and says what each did last at `/api/status/clocks`. Among
 *   them: a scheduled todo surfacing on its day, Ready todos starting, parked
 *   Dos revived, roles woken on their schedules and alerts, the Inbox's
 *   pushes, the release check, retention, and the lander's, the Mac
 *   service's and a hub's environments' sweeps. Boot logs loudly any that
 *   should be running and isn't.
 * - **One-off passes**, each until it is done: the delta sweep (AFK-503),
 *   the stored-card rewrite (AFK-764) and the role question restore (AFK-1018).
 * - **The stall log** (AFK-514), which writes an `[afk] stall: …` line when
 *   the event loop is held past half a second, and tallies each stall by
 *   hour, install and process into the store each minute (AFK-2295, see
 *   `lib/stall-log.ts`).
 * - **Route timings** (AFK-1745): every request's duration and status, by
 *   route and install, added to the store each minute (see
 *   `lib/route-timings.ts`).
 * - **One probe of the login shell** (AFK-551), fired and not awaited, so a
 *   start on a machine too loaded to answer the next probe in time has a last
 *   good environment to fall back on (see `lib/shell-env.ts`).
 * - **Two listeners:** the websocket server (AFK-273, ADR 0031), which has
 *   to be bound before a browser can attach to a hub's shell pod (see
 *   `lib/pty-server.ts`); and the design origin (AFK-845), which serves
 *   agent-written designs on an origin of their own, sandboxed (see
 *   `lib/design-origin.ts`).
 *
 * - **Work in flight** (AFK-2013): what a previous lifetime left under way —
 *   landings, deliveries, environments' deploys, declared tools' calls,
 *   images, release builds, cells' toolchains — taken over once, through
 *   `lib/takeover.ts`'s list, before anything here can start work of its own.
 *
 * - **The warm-up** (AFK-4636): this server asks itself for the routes
 *   people open first, and the gate holds every other request until it ends
 *   or 5 s pass, so nobody meets it cold (see `lib/warm-up.ts`). On a hub
 *   the leader warms before pointing the door at itself.
 *
 * Only what must hold before the first request is awaited here: the
 * takeover of work in flight, and the boot sweep's reconciling of sessions. A clock's first tick runs at a random moment in the next few
 * seconds unless its spec says otherwise (AFK-726, `boot-jitter.ts`), so the
 * clocks neither hold the server's start nor land on the pool together.
 *
 * On a hub (AFK-1066, `lib/leader.ts`), all of it waits on the lease: a
 * standby answers every request 503 (`lib/leader-gate.ts`, AFK-5772), its
 * store opens, and nothing else starts until it leads. The takeover runs
 * before the leader points the door here, and the proxy serves nothing
 * until it has finished, so no request is served before its predecessor's
 * work is taken over, even where the door's slice still names this pod's
 * address. Sessions are held until the takeover wires their factories.
 * `register` returns at once there, so the standby is up and a rolling
 * update can proceed while the old leader still serves.
 *
 * A failure is logged rather than thrown: `register` must finish before the
 * server takes requests, and a platform whose clocks cannot start should
 * still boot, answer its health check and show you why. Each is tried on its
 * own, so one failing never stops the others.
 */
import { catalogueFirst } from "@/lib/catalogue-first";
import { relayExecFile } from "@/lib/exec-relay";
import { log, routeConsole } from "@/lib/log";
import { quietReports } from "@/lib/quiet-report";
import { zoneProblem } from "@/lib/board-calendar";

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Every execFile through the exec relay (AFK-7713): synchronously, before the first dynamic import,
  // since a module that holds a promisify(execFile) from its load would keep the unrelayed one.
  relayExecFile();
  // Every diagnostic report without the network (AFK-7200): the Agent SDK asks for one at each query().
  // A static import, so the readers' wiring stays the first module the boot loads (AFK-5227).
  quietReports();
  // Every line JSON where a cluster reads it (AFK-2224): Next's own and its libraries' too.
  routeConsole();
  // An AFK_TIME_ZONE the board can't read, once (AFK-2778): its days start at London's midnight instead.
  const zone = zoneProblem();
  if (zone) log.error("board-calendar", zone);
  // A todo's readers (AFK-5227): wired before anything files, so every
  // filing and edit asks its kind and its waits. The store asks them through a
  // seam this sets, and loads neither itself.
  try {
    await import("./lib/todo-readers-wire");
  } catch (e) {
    log.error("boot", "a todo's readers were not wired", e);
  }
  // The Inbox's summary to the read it is kept from (AFK-6495), on every
  // replica before the lease: a standby's pre-warm asks for the chrome's
  // Inbox through /api/status before it leads (AFK-9039).
  try {
    await import("./lib/inbox-wire");
  } catch (e) {
    log.error("boot", "the Inbox's summary was not wired", e);
  }
  // No session here until the takeover wires their factories (AFK-5772):
  // on a hub, the door can reach a standby whose slice address it still holds.
  const { holdSessionsUntilWired } = await import("./lib/session-factories");
  holdSessionsUntilWired();
  // The moved mark (AFK-3354): first, before anything writes. A store the
  // switch marked as moved to another hub starts nothing here, and the proxy
  // answers every request saying where the board went.
  const { holdIfMoved } = await import("./lib/moved-mark");
  const moved = await holdIfMoved();
  if (moved) {
    log.error("boot", `✗ ${moved}`);
    return;
  }
  try {
    // The stall log (AFK-514): first, and before the lease, since a standby
    // serves requests too and a stall there is just as real.
    const { startStallLog, stallFlushClock } = await import("./lib/stall-log");
    const { startClock } = await import("./lib/clock");
    startStallLog();
    startClock(stallFlushClock);
  } catch (e) {
    log.error("boot", "the stall log did not start", e);
  }
  try {
    // The hub's server readings (AFK-3957): before the lease too, since the
    // standby's memory and lease reads are what the leader can't see itself.
    const { serverReadingsClock, startServerReadings } = await import("./lib/server-readings");
    const { startClock } = await import("./lib/clock");
    startServerReadings();
    startClock(serverReadingsClock);
  } catch (e) {
    log.error("boot", "the server readings did not start", e);
  }
  try {
    // The machine routes' body caps (AFK-8119), before route timings hooks
    // the same server, so a body refused here is still timed there; and,
    // behind them, runners' outbox posts answered before Next (AFK-13190).
    const { startBodyCaps } = await import("./lib/body-caps");
    startBodyCaps((await import("./lib/runner-events-before-next")).answerBeforeNext);
  } catch (e) {
    log.error("boot", "the machine routes' body caps did not start", e);
  }
  try {
    // Route timings (AFK-1745): before the lease too, for the same reason,
    // with the clock that adds them to the store every minute.
    const { routeTimingsClock, startRouteTimings } = await import("./lib/route-timings");
    const { startClock } = await import("./lib/clock");
    startRouteTimings();
    startClock(routeTimingsClock);
  } catch (e) {
    log.error("boot", "route timings did not start", e);
  }
  try {
    // The front door's access log (AFK-4641), on a hub alone: before the
    // lease too, since the door reaches whichever replica leads.
    const { doorLogClock, startDoorLog } = await import("./lib/door-log");
    const { startClock } = await import("./lib/clock");
    startDoorLog();
    startClock(doorLogClock);
  } catch (e) {
    log.error("boot", "the door's log did not start", e);
  }
  try {
    // The health metrics (AFK-2223): before the lease too, since every
    // replica says whether it leads and sends its own routes; the leader
    // alone adds the installation's figures. A no-op while they are off.
    const { healthMetricsClock } = await import("./lib/health-metrics-clock");
    const { startClock } = await import("./lib/clock");
    startClock(healthMetricsClock);
  } catch (e) {
    log.error("boot", "the health metrics did not start", e);
  }
  // A hub (AFK-810) skips what only the dev server boots: see `lib/hub.ts`.
  const { onHub } = await import("./lib/hub");
  const hub = onHub();
  // The home every sweep below judges against this instance's store (AFK-884).
  // Not caught: loading it is where an instance whose store is not the real
  // board refuses the real ~/.afk, and nothing below may start on it.
  const { AFK_HOME } = await import("./lib/repo-path");
  log.info("boot", `home is ${AFK_HOME}`);
  await loadBeforeLeading();
  // A hub's two replicas (AFK-1066): only the one holding the lease boots
  // anything below, and the other stands by until it takes the lease over.
  // So what a previous leader left in flight is marked or resumed by the
  // server that takes over, and never under a leader still running it.
  const { leaseOn, standForLeaderHere } = await import("./lib/leader");
  if (leaseOn()) {
    // The side port and the designs origin listen on a standby too (AFK-8527):
    // a stopping leader points the door's slice, every port of it, at a warm
    // standby, and each port holds what reaches it until this server serves.
    try {
      const { startPtyServer } = await import("./lib/pty-server");
      startPtyServer();
    } catch (e) {
      log.error("boot", "the terminal's websocket server did not start", e);
    }
    try {
      const { startDesignOrigin } = await import("./lib/design-origin");
      await startDesignOrigin();
    } catch (e) {
      log.error("boot", "the design origin did not start", e);
    }
    const [{ markServerStopped, noteLeaseFailure }, { readReleasesAhead }] = await Promise.all([import("./lib/server-readings"), import("./lib/releases-warm")]);
    await standForLeaderHere(
      // The leader warms before it boots, so Overview's minute and the catalogue start once the warm-up has ended.
      { takeOver: () => takeOver(), lead: () => boot(hub).then(startOverviewMinuteOnce) },
      { leaseFailed: (message) => noteLeaseFailure(message), stopping: (code) => Promise.all([markServerStopped(code), import("./lib/runner-link").then((m) => m.handOverCalls())]).then(() => {}), readReleasesAhead },
    );
    return;
  }
  // A single server's first two minutes, profiled as a hub's leader's are (AFK-6139).
  try {
    const { startServerProfile } = await import("./lib/stall-profile");
    startServerProfile("this server boots");
  } catch (e) {
    log.error("boot", "the stall profile did not start", e);
  }
  await takeOver();
  await boot(hub);
  await warmFirst();
}

/**
 * A single server's warm-up (AFK-4636): started as `register` returns, since
 * Next answers nothing before then, and never awaited, since its requests
 * are this server's own. The gate holds everyone else's until it ends, at
 * most `WARM_HOLD_MS` from now. A hub's leader warms in `leader.ts` instead.
 */
async function warmFirst(): Promise<void> {
  try {
    const { WARM_HOLD_MS, warmBeforeServing } = await import("./lib/warm-up");
    const { readReleasesAhead } = await import("./lib/releases-warm");
    void warmBeforeServing(Date.now() + WARM_HOLD_MS, true, readReleasesAhead)
      .catch((e: unknown) => log.error("boot", "the warm-up failed", e))
      .finally(startOverviewMinuteOnce);
  } catch (e) {
    log.error("boot", "the warm-up did not start", e);
  }
}

/**
 * Overview's minute, read once the warm-up has ended and off any look
 * (AFK-5423), so the first look after a boot waits on no six-week read. On a
 * single server it would otherwise run beside the warm-up and slow its first
 * requests.
 *
 * It and the cells' schedule wait first for the model catalogue's CLI to be
 * asked, `CATALOGUE_FIRST_MS` at most (`lib/catalogue-first.ts`, AFK-15132),
 * so on a board on PGlite that ask goes out before their reads take the
 * thread, rather than under the first page after them. A hub's leader waits
 * the same, though its store is another process and its reads hold no file
 * read back: a look in that wait starts the computation itself, as one
 * before the warm-up's end does, and the minute's start joins it.
 */
async function startOverviewMinuteOnce(): Promise<void> {
  await catalogueFirst(warmCatalogueOnce);
  // The cells' schedule too (AFK-5094): Activity's Up next waits on it where none is kept.
  void startScheduleOnce();
  try {
    const { startOverviewMinute } = await import("./lib/overview-minute-read");
    // Metrics' fill follows the minute's first read, so their cold weeks never share the disk (AFK-3862).
    void startOverviewMinute().then(startMetricsFillOnce);
  } catch (e) {
    log.error("boot", "Overview's minute did not start", e);
  }
}

/**
 * The pickers' model catalogue, fetched once off any look (AFK-4109), so a
 * new leader's first look at the composer or Settings › Models doesn't wait
 * for the CLI's spawn. Started once the warm-up has ended, ahead of
 * Overview's minute, which waits for `onAsked`. Logged, never thrown.
 */
async function warmCatalogueOnce(onAsked: () => void): Promise<void> {
  try {
    const { warmModels } = await import("./lib/model-list");
    await warmModels(onAsked);
  } catch (e) {
    log.error("boot", "the model catalogue was not warmed", e);
  }
}

/**
 * The kept cells' schedule's first reading (AFK-5094), off any look, once
 * the warm-up has ended and the catalogue's CLI has been asked: through the keep's own flight, so the first look at
 * Activity, pace or a milestone joins it rather than starting its own.
 */
async function startScheduleOnce(): Promise<void> {
  try {
    const { freshenSchedule } = await import("./lib/schedule-kept");
    void freshenSchedule();
  } catch (e) {
    log.error("boot", "the kept schedule did not start", e);
  }
}

/**
 * Metrics' fill at boot (AFK-3862): every scope's finished weeks read off
 * any look, once Overview's minute has read the weeks they share. Its clock
 * takes each turn of the day after it. Logged, never thrown.
 */
async function startMetricsFillOnce(): Promise<void> {
  try {
    const { fillMetrics } = await import("./lib/metrics-fill");
    await fillMetrics();
  } catch (e) {
    log.error("boot", "Metrics' fill did not start", e);
  }
}

/**
 * What this server reads once from the home before it leads or serves, so
 * no clock, route or spawn reads it on a hub's shared volume with the thread
 * held: openbao.json (AFK-14248), which the OpenBao watch reads again each
 * tick, the gateway's signing key (AFK-14253), and the cells' and Macs'
 * token keys with their refusals, the design links' key and a files board's
 * issuer key (AFK-15076). A read that fails is logged, and its sync fallback
 * reads it at first use.
 */
async function loadBeforeLeading(): Promise<void> {
  try {
    const { loadOpenBaoConfig } = await import("./lib/openbao");
    await loadOpenBaoConfig();
  } catch (e) {
    log.error("boot", "openbao.json could not be read at boot", e);
  }
  try {
    const { loadGatewayKey } = await import("./lib/gateway/token");
    await loadGatewayKey();
  } catch (e) {
    log.error("boot", "the gateway's signing key could not be read at boot", e);
  }
  try {
    const [{ loadCellTokens }, { loadMacTokens }] = await Promise.all([import("./lib/cells/tokens"), import("./lib/mac-service/tokens")]);
    await Promise.all([loadCellTokens(), loadMacTokens()]);
  } catch (e) {
    log.error("boot", "the cells' and Macs' token keys could not be read at boot", e);
  }
  try {
    const { loadDesignKey } = await import("./lib/design-links");
    await loadDesignKey();
  } catch (e) {
    log.error("boot", "the design links' key could not be read at boot", e);
  }
  try {
    const { loadIssuerFileKey } = await import("./lib/account-issuer");
    await loadIssuerFileKey();
  } catch (e) {
    log.error("boot", "afk's issuer key could not be read at boot", e);
  }
}

/** The first of what `register` starts, once this server leads: before any request reaches it on a hub. */
async function takeOver(): Promise<void> {
  // Again here, so Next's Edge build of this file drops everything below.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // What the session code calls above it (AFK-5214): the harness and docs
  // servers, the Delivery lead's answers, a stored card's answerers and a
  // role's words, wired before anything here can start a session.
  // `session-factories.ts` declares them below the tools that reach the
  // session manager, and this sets them.
  try {
    await import("./lib/session-wire");
  } catch (e) {
    log.error("boot", "the session factories were not wired", e);
  }
  // The cells' and Macs' refusals again (AFK-15076): a standby's were read
  // at its boot, and a forget its leader wrote since must hold here at once.
  await import("./lib/dial-out/identity")
    .then(({ refreshForgotten }) => refreshForgotten())
    .catch((e) => log.error("boot", "the machines' refusals were not read again", e));
  try {
    // Before anything can revive (AFK-3342): a store restored from
    // another board holds every revive until its transcripts are carried.
    const { holdRevivesAtBoot } = await import("./lib/revive-hold");
    const held = await holdRevivesAtBoot();
    if (held) log.info("boot", held);
  } catch (e) {
    log.error("boot", "✗ whether this store was restored was not checked", e);
  }
  try {
    const { primeShellEnv } = await import("./lib/shell-env");
    primeShellEnv();
  } catch (e) {
    log.error("boot", "the boot probe of the login shell did not start", e);
  }
  try {
    // A hub's own key into the board's OpenBao (AFK-2005), made before
    // OpenBao starts so the real board's first boot on a hub signs in with it.
    const { onHub } = await import("./lib/hub");
    if (onHub()) {
      const { ensureHubBoardKey } = await import("./lib/openbao-hub");
      await ensureHubBoardKey();
    }
  } catch (e) {
    log.error("boot", "the board's OpenBao key was not made", e);
  }
  try {
    // Before the sweep that revives sessions, and before a resumed delivery
    // or landing reads a secret: afk's own, which this starts loading (AFK-643).
    const { startOpenBao } = await import("./lib/openbao-boot");
    startOpenBao();
  } catch (e) {
    log.error("boot", "OpenBao did not start", e);
  }
  try {
    // Work in flight (AFK-2013): each kind in `lib/takeover.ts`, each logged on its own.
    const { takeOverInFlight } = await import("./lib/takeover");
    await takeOverInFlight();
  } catch (e) {
    log.error("boot", "✗ work in flight could not be taken over", e);
  }
  try {
    // Bound before the door is pointed here (AFK-8312): the door's designs
    // route reaches this listener directly, with nothing that could wait.
    const { startDesignOrigin } = await import("./lib/design-origin");
    await startDesignOrigin();
  } catch (e) {
    log.error("boot", "the design origin did not start", e);
  }
}

/** Everything else `register` starts, once this server leads and has taken over. */
async function boot(hub: boolean): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (hub) {
    try {
      // A hub's cells sign in to its OpenBao with JWTs this key signs
      // (AFK-811). Made now, so its public half is there for the user's
      // `deploy/hub/openbao/init.py cells` before any cell joins.
      const { cellsJwtPublicKey, loadCellsJwtKey } = await import("./lib/cells/openbao-jwt");
      await loadCellsJwtKey();
      cellsJwtPublicKey();
    } catch (e) {
      log.error("boot", "the cells' OpenBao key was not made", e);
    }
  }
  try {
    // query_history's roles are granted what they read of any table this
    // release's migrations made (AFK-811): here, once a server process
    // (AFK-1017), since Next's dev server opens the store again in a fresh
    // worker for every dynamic page it serves.
    const { grantHistoryRoles } = await import("./lib/store/bound/grants");
    void grantHistoryRoles()
      .then((done) => done === "granted" && log.info("boot", "query_history's roles granted on this board's tables"))
      .catch((error) => log.error("boot", "query_history's grants were not applied", (error as Error).message));
  } catch (e) {
    log.error("boot", "query_history's grants did not start", e);
  }
  try {
    // The record of installs (AFK-2376): the first process to boot this
    // version writes its row, and a dev server none.
    const { recordInstall } = await import("./lib/store/bound/installs");
    const { recordThisInstall } = await import("./lib/installs");
    void recordThisInstall({ recordInstall })
      .then((version) => version && log.info("boot", `install of ${version} recorded`))
      .catch((error) => log.error("boot", "this install was not recorded", (error as Error).message));
  } catch (e) {
    log.error("boot", "this install was not recorded", e);
  }
  try {
    // Every open todo not yet read for its waits (AFK-3166), so the install
    // that brings the reading reads the open list. A minute on, so it spawns
    // nothing while the boot is busy; capped, and booked as the platform's.
    const { backfillWaitReadings } = await import("./lib/todo-waits");
    setTimeout(() => {
      void backfillWaitReadings()
        .then((n) => n > 0 && log.info("boot", `reading the waits of ${n} open todos`))
        .catch((error) => log.error("boot", "the wait readings' backfill failed", (error as Error).message));
    }, 60_000).unref();
  } catch (e) {
    log.error("boot", "the wait readings' backfill did not start", e);
  }
  try {
    // Every todo in the kind reading's scope still missing an answer
    // (AFK-3404): the todos whose old kind retired, every open todo, and
    // those closed lately. Idempotent, so a boot after it calls nothing.
    const { backfillKindReadings } = await import("./lib/todo-kind");
    setTimeout(() => {
      void backfillKindReadings()
        .then((n) => n > 0 && log.info("boot", `reading the kind and size of ${n} todos`))
        .catch((error) => log.error("boot", "the kind readings' backfill failed", (error as Error).message));
    }, 60_000).unref();
  } catch (e) {
    log.error("boot", "the kind readings' backfill did not start", e);
  }
  try {
    // Each client's Vercel binding moved into a connection, with a deliver
    // use for each Vercel target on its team (AFK-9817); then each token a
    // build before this one moved leaves its delivery secret, and the
    // targets that named it (AFK-10069). Idempotent.
    const { moveVercelBindings, retireVercelSecrets } = await import("./lib/connections/vercel-move");
    void moveVercelBindings()
      .then((n) => n > 0 && log.info("boot", `${n} Vercel installations now keep their token in a client's connection`))
      .catch((error) => log.error("boot", "the Vercel bindings were not moved into connections", (error as Error).message))
      .then(() => retireVercelSecrets())
      .then((n) => n > 0 && log.info("boot", `${n} Vercel delivery secrets are gone, their tokens kept only in a client's connection`))
      .catch((error) => log.error("boot", "the moved Vercel delivery secrets were not removed", (error as Error).message));
  } catch (e) {
    log.error("boot", "the Vercel bindings' move did not start", e);
  }
  try {
    // Whether the files the store's rows name under the home are there
    // (AFK-4950): a move, a restore or a sweep can leave rows naming files
    // the disk doesn't hold. A minute on, off the boot's busy start.
    const { logHomeFiles } = await import("./lib/home-files");
    setTimeout(() => {
      void logHomeFiles().catch((error) => log.error("boot", "the home's files were not looked for", (error as Error).message));
    }, 60_000).unref();
  } catch (e) {
    log.error("boot", "the look for the home's files did not start", e);
  }
  if (!hub) {
    // The dev server's one person (AFK-1036), made at boot from its one
    // user, so every act from the first records them.
    const { macPerson } = await import("./lib/people");
    const { holdMacSubscriptions } = await import("./lib/account-holder");
    void macPerson()
      .then((p) => log.info("boot", `the dev server's person is ${p.name}`))
      // And they hold every subscription nobody holds yet (AFK-1053), so
      // the dev server's line never waits on the holder rule.
      .then(() => holdMacSubscriptions())
      .then((n) => n > 0 && log.info("boot", `the dev server's person now holds ${n} subscription${n === 1 ? "" : "s"}`))
      .catch((error) => log.error("boot", "the dev server's person was not made", (error as Error).message));
  }
  try {
    // Built records of changes an earlier process left, which nobody can
    // take now that its list of builds is gone (AFK-5444).
    const { clearChangeRecordFiles } = await import("./lib/change-record-builds");
    void clearChangeRecordFiles().catch((e) => log.error("boot", "the built records of changes were not cleared", e));
  } catch (e) {
    log.error("boot", "the built records of changes were not cleared", e);
  }
  try {
    const { startSessionBootSweep } = await import("./lib/session-boot-sweep");
    await startSessionBootSweep();
  } catch (e) {
    log.error("boot", "the session boot sweep did not run", e);
  }
  try {
    // The clocks (AFK-1102): each sweep's spec, in `lib/clocks.ts`.
    const { startClocks } = await import("./lib/clocks");
    await startClocks();
  } catch (e) {
    log.error("boot", "✗ the clocks did not start", e);
  }
  try {
    // The kill switch (AFK-1062): an engagement this server missed, written
    // while it was down or by the board-down command, is carried out now,
    // and any later one as its write's nudge arrives.
    const { watchKillSwitch } = await import("./lib/kill-switch");
    void watchKillSwitch().catch((e) => log.error("boot", "the kill switch couldn't be watched", e));
  } catch (e) {
    log.error("boot", "the kill switch couldn't be watched", e);
  }
  try {
    // Once ever (AFK-764): the cards already in the Inbox, rewritten by their askers.
    const { startStoredRewrite } = await import("./lib/stored-rewrite");
    void startStoredRewrite().catch((e) => log.error("boot", "startStoredRewrite failed", e));
  } catch (e) {
    log.error("boot", "the stored-card rewrite did not start", e);
  }
  try {
    // Once ever (AFK-1018): what a by-hand end of a role's session withdrew, put back.
    const { restoreRoleQuestions } = await import("./lib/role-question-restore");
    void restoreRoleQuestions().catch((e) => log.error("boot", "restoreRoleQuestions failed", e));
  } catch (e) {
    log.error("boot", "the role question restore did not start", e);
  }
  // On a hub too: machines' channels on the door's machines hostname
  // (AFK-965), and people's terminal and nudges on the board's (AFK-1124).
  try {
    const { startPtyServer } = await import("./lib/pty-server");
    startPtyServer();
  } catch (e) {
    log.error("boot", "the terminal's websocket server did not start", e);
  }
  try {
    // The Mac service (AFK-646): the relays of leases held across a restart,
    // so a session's next idb call finds one. Its sweep is a clock.
    const { liveMacJobs } = await import("./lib/store/bound/macs");
    const { hydrateLeases, listenForLeases } = await import("./lib/simulators");
    listenForLeases();
    const leased = (await liveMacJobs()).filter((j) => j.kind === "simulator" && j.state === "leased" && j.sessionId);
    void hydrateLeases([...new Set(leased.map((j) => j.sessionId!))]);
  } catch (e) {
    log.error("boot", "the Mac service did not start", e);
  }
  try {
    const { startDeltaSweep } = await import("./lib/delta-sweep");
    void startDeltaSweep().catch((e) => log.error("boot", "startDeltaSweep failed", e));
  } catch (e) {
    log.error("boot", "the delta sweep did not start", e);
  }
}
