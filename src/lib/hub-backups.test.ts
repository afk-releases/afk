import { afterEach, describe, expect, it, vi } from "vitest";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import { collectFromCredentials, sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import {
  backupPartsOf,
  HUB_BACKUPS_SILENT_MS,
  hubBackups,
  hubBackupsReadings,
  hubExportAlert,
  judgeExport,
  judgePgBackups,
  judgeSnapshot,
  plain,
  runBound,
  readBackupsAnswer,
  readExportCronJob,
  readHubBackups,
  watchedParts,
  type PgBackup,
  type PgBackupsReading,
} from "./hub-backups";

const NOW = new Date("2026-11-07T09:00:00.000Z");
const hours = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const URL_ = "http://afk-backup-reader.afk.svc:5001/";
const BOTH = ["afk-pg", "openbao"] as const;

const g = globalThis as unknown as { __afkHubBackups?: unknown; __afkHubExportAlerting?: unknown };
afterEach(() => {
  delete g.__afkHubBackups;
  delete g.__afkHubExportAlerting;
  vi.useRealTimers();
});

const backup = (name: string, phase: string, startedH: number, error: string | null = null): PgBackup => ({
  name,
  phase,
  createdAt: hours(startedH),
  startedAt: hours(startedH),
  stoppedAt: phase === "running" ? null : hours(startedH - 0.1),
  error,
});
/** A Backup tonight's ScheduledBackup made, not yet started: CloudNativePG's phase `started` comes before its `startedAt`. */
const made = (name: string, madeH: number): PgBackup => ({ name, phase: "started", createdAt: hours(madeH), startedAt: null, stoppedAt: null, error: null });
/** The Cluster's conditions as CloudNativePG writes them (pkg/conditions, api/v1), each by its reason. */
const CONDITIONS = {
  ContinuousArchivingSuccess: { type: "ContinuousArchiving", status: "True", message: "Continuous archiving is working" },
  ContinuousArchivingFailing: { type: "ContinuousArchiving", status: "False", message: "unexpected failure invoking barman-cloud-wal-archive: exit status 1" },
  LastBackupSucceeded: { type: "LastBackupSucceeded", status: "True", message: "Backup was successful" },
  BackupStarted: { type: "LastBackupSucceeded", status: "False", message: "New Backup starting up" },
  LastBackupFailed: { type: "LastBackupSucceeded", status: "False", message: "encountered an error while taking the backup: exit status 4" },
} as const;
type Reason = keyof typeof CONDITIONS;
const pg = (
  backups: PgBackup[],
  { archiving = "ContinuousArchivingSuccess", lastBackup = "LastBackupSucceeded" }: { archiving?: Reason; lastBackup?: Reason } = {},
  createdH = 400,
): PgBackupsReading => ({
  cluster: { createdAt: hours(createdH), conditions: [archiving, lastBackup].map((reason) => ({ ...CONDITIONS[reason], reason })) },
  backups,
});
const snapshot = (lastSuccessfulH: number | null, createdH = 400) => ({
  cronJob: { createdAt: hours(createdH), lastScheduleTime: hours(6.5), lastSuccessfulTime: lastSuccessfulH === null ? null : hours(lastSuccessfulH) },
});
const answer = (parts: object) => ({ parts });
const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const refused = (async () => {
  throw new Error("connect ECONNREFUSED 10.0.0.9:5001");
}) as unknown as typeof fetch;

describe("afk-pg's nightly base backup (AFK-5072)", () => {
  it("reads ok for last night's completed backup with archiving and LastBackupSucceeded True", () => {
    const r = judgePgBackups(pg([backup("b2", "completed", 7), backup("b1", "completed", 31)]), NOW);
    expect(r).toMatchObject({ bad: false, label: "afk-pg's nightly base backup completed at 2026-11-07 02:06 UTC" });
    expect(r.details).toMatchObject({ reasons: [], lastCompleted: { name: "b2" } });
  });

  it("reads bad where the newest finished backup failed, though an older one is still in the window", () => {
    const r = judgePgBackups(pg([backup("b1", "completed", 20), backup("b2", "failed", 7, "barman-cloud-backup exited 1")]), NOW);
    expect(r.bad).toBe(true);
    expect(r.label).toBe("afk-pg's nightly base backup b2 failed at 2026-11-07 02:06 UTC");
    expect(r.details).toMatchObject({ newest: { name: "b2", phase: "failed", error: "barman-cloud-backup exited 1" } });
    expect(String(r.details?.runbook)).toMatch(/status\.error/);
  });

  it("names the route that takes a base the day a nightly fails, and no kubectl a session can't run (AFK-12382)", () => {
    const runbook = String(judgePgBackups(pg([backup("b1", "completed", 20), backup("b2", "failed", 7)]), NOW).details?.runbook);
    expect(runbook).toMatch(/on the day one failed: afk's declared tool take-base-backup on the hub's step, which the ops manager alone calls/);
    expect(runbook).toMatch(/refuses while a base of afk-pg runs or where one was taken that hour\. The installation's Ops policy says when it may be called/);
    expect(runbook).not.toMatch(/kubectl cnpg backup/);
  });

  it("judges by the newest finished one, so tonight's run under way leaves last night's standing", () => {
    expect(judgePgBackups(pg([backup("b2", "running", 0.5), backup("b1", "completed", 24.5)]), NOW).bad).toBe(false);
  });

  it("reads bad where no backup completed within the window, or none ever did", () => {
    const old = judgePgBackups(pg([backup("b1", "completed", 30)]), NOW);
    expect(old).toMatchObject({ bad: true, label: "afk-pg's last good base backup completed at 2026-11-06 03:06 UTC, 29 h ago" });
    expect(judgePgBackups(pg([]), NOW)).toMatchObject({ bad: true, label: "afk-pg has no completed nightly base backup" });
  });

  it("reads bad where archiving or LastBackupSucceeded isn't True, or archiving says nothing", () => {
    const archiving = judgePgBackups(pg([backup("b1", "completed", 7)], { archiving: "ContinuousArchivingFailing" }), NOW);
    expect(archiving).toMatchObject({ bad: true, label: "afk-pg's WAL archiving reads ContinuousArchivingFailing" });
    const last = judgePgBackups(pg([backup("b2", "failed", 7, "exit status 4"), backup("b1", "completed", 31)], { lastBackup: "LastBackupFailed" }), NOW);
    expect(last).toMatchObject({ bad: true });
    expect(last.details?.reasons).toContain("afk-pg's LastBackupSucceeded reads LastBackupFailed");
    const none = pg([backup("b1", "completed", 7)]);
    none.cluster.conditions = none.cluster.conditions.filter((c) => c.type !== "ContinuousArchiving");
    expect(judgePgBackups(none, NOW)).toMatchObject({ bad: true, label: "afk-pg reads no ContinuousArchiving condition" });
  });

  it("reads ok while tonight's run is under way, as CloudNativePG reads it from the moment it starts (AFK-5954)", () => {
    const started = judgePgBackups(pg([made("b2", 0.05), backup("b1", "completed", 24)], { lastBackup: "BackupStarted" }), NOW);
    expect(started).toMatchObject({ bad: false, label: "afk-pg's nightly base backup b2, made at 2026-11-07 08:57 UTC, is under way" });
    expect(started.details).toMatchObject({ reasons: [], running: { name: "b2", phase: "started", createdAt: hours(0.05), startedAt: null }, runBound: "4 h", runBoundFrom: null });
    const running = judgePgBackups(pg([backup("b2", "running", 1.5), backup("b1", "completed", 24)], { lastBackup: "BackupStarted" }), NOW);
    expect(running).toMatchObject({ bad: false, label: "afk-pg's nightly base backup b2, started at 2026-11-07 07:30 UTC, is under way" });
  });

  it("reads bad once tonight's run is unfinished past the bound, naming it and since when, hours before the window would (AFK-5954)", () => {
    const stuck = judgePgBackups(pg([backup("b2", "running", 4.5), backup("b1", "completed", 24)], { lastBackup: "BackupStarted" }), NOW);
    expect(stuck).toMatchObject({
      bad: true,
      label: "afk-pg's nightly base backup b2, started at 2026-11-07 04:30 UTC, is still running after 4 h 30 min, past the 4 h a run may take",
    });
    expect(stuck.details).toMatchObject({ running: { name: "b2", phase: "running" }, lastCompleted: { name: "b1" } });
    const neverStarted = judgePgBackups(pg([made("b2", 5), backup("b1", "completed", 24)], { lastBackup: "BackupStarted" }), NOW);
    expect(neverStarted).toMatchObject({ bad: true, label: "afk-pg's nightly base backup b2, made at 2026-11-07 04:00 UTC, is still started after 5 h, past the 4 h a run may take" });
  });

  /** A completed base that ran `tookH` hours, from `startedH` hours ago. */
  const took = (name: string, startedH: number, tookH: number): PgBackup => ({
    name,
    phase: "completed",
    createdAt: hours(startedH),
    startedAt: hours(startedH),
    stoppedAt: hours(startedH - tookH),
    error: null,
  });

  it("reads a run past 4 h ok while it is within twice the last completed base's length, naming that bound (AFK-12278)", () => {
    const onPace = judgePgBackups(pg([backup("b2", "running", 4.5), took("b1", 24, 2.72)], { lastBackup: "BackupStarted" }), NOW);
    expect(onPace).toMatchObject({ bad: false, label: "afk-pg's nightly base backup b2, started at 2026-11-07 04:30 UTC, is under way" });
    expect(onPace.details).toMatchObject({ reasons: [], runBound: "5 h 26 min", runBoundFrom: "b1" });
  });

  it("reads a run bad once past twice the last completed base's length, in hours and minutes (AFK-12278)", () => {
    const stalled = judgePgBackups(pg([backup("b2", "running", 5.5), took("b1", 24, 2.72)], { lastBackup: "BackupStarted" }), NOW);
    expect(stalled).toMatchObject({
      bad: true,
      label: "afk-pg's nightly base backup b2, started at 2026-11-07 03:30 UTC, is still running after 5 h 30 min, past the 5 h 26 min a run may take, twice the 2 h 43 min b1 took",
    });
    expect(stalled.details).toMatchObject({ runBound: "5 h 26 min", runBoundFrom: "b1" });
  });

  it("words a run just past its bound as past it, its age taken up to the minute and the bound cut down (AFK-12278)", () => {
    const second = judgePgBackups(pg([backup("b2", "running", 4 + 1 / 3600), took("b1", 24, 1)], { lastBackup: "BackupStarted" }), NOW);
    expect(second.label).toMatch(/is still running after 4 h 1 min, past the 4 h a run may take$/);
    // Twice 2 h 43.2 min is 5 h 26.4 min; a run at 5 h 26.5 min is past it, in the same minute.
    const sameMinute = judgePgBackups(pg([backup("b2", "running", 5 + 26.5 / 60), took("b1", 24, 2.72)], { lastBackup: "BackupStarted" }), NOW);
    expect(sameMinute.label).toMatch(/after 5 h 27 min, past the 5 h 26 min a run may take, twice the 2 h 43 min b1 took$/);
  });

  it("reads a run past 4 h bad where no base has completed to measure (AFK-12278)", () => {
    const first = judgePgBackups(pg([backup("b1", "running", 4.5)], { lastBackup: "BackupStarted" }, 5), NOW);
    expect(first).toMatchObject({ bad: true, label: "afk-pg's nightly base backup b1, started at 2026-11-07 04:30 UTC, is still running after 4 h 30 min, past the 4 h a run may take" });
    expect(first.details).toMatchObject({ runBound: "4 h", runBoundFrom: null });
  });

  it("keeps 4 h where twice the last base is shorter (AFK-12278)", () => {
    expect(runBound(took("b1", 24, 0.8))).toEqual({ ms: 4 * 3_600_000, from: null });
    expect(runBound(took("b1", 24, 2))).toEqual({ ms: 4 * 3_600_000, from: null });
    expect(runBound(took("b1", 24, 2.5))).toEqual({ ms: 5 * 3_600_000, from: { name: "b1", ms: 2.5 * 3_600_000 } });
  });

  it("keeps 4 h where the last completed base has no start to measure from (AFK-12278)", () => {
    expect(runBound({ ...took("b1", 24, 3), startedAt: null })).toEqual({ ms: 4 * 3_600_000, from: null });
  });

  it("keeps 4 h where the last completed base has no stop (AFK-12278)", () => {
    expect(runBound({ ...took("b1", 24, 3), stoppedAt: null })).toEqual({ ms: 4 * 3_600_000, from: null });
  });

  it("keeps 4 h where the last completed base stopped before it started, or at once (AFK-12278)", () => {
    expect(runBound({ ...took("b1", 24, 3), stoppedAt: hours(25) })).toEqual({ ms: 4 * 3_600_000, from: null });
    expect(runBound(took("b1", 24, 0))).toEqual({ ms: 4 * 3_600_000, from: null });
  });

  it("keeps 4 h where no base has completed (AFK-12278)", () => {
    expect(runBound(null)).toEqual({ ms: 4 * 3_600_000, from: null });
  });

  it("reads BackupStarted bad where no Backup is unfinished, and LastBackupFailed bad whatever is under way (AFK-5954)", () => {
    const none = judgePgBackups(pg([backup("b1", "completed", 7)], { lastBackup: "BackupStarted" }), NOW);
    expect(none).toMatchObject({ bad: true, label: "afk-pg's LastBackupSucceeded reads BackupStarted" });
    const failed = judgePgBackups(pg([backup("b2", "running", 1), backup("b1", "completed", 7)], { lastBackup: "LastBackupFailed" }), NOW);
    expect(failed).toMatchObject({ bad: true, label: "afk-pg's LastBackupSucceeded reads LastBackupFailed" });
  });

  it("reads ok for a cluster made within the window that has had no night yet", () => {
    const young = pg([], {}, 5);
    young.cluster.conditions = [];
    expect(judgePgBackups(young, NOW)).toMatchObject({ bad: false, label: "afk-pg has had no nightly base backup yet" });
  });
});

describe("OpenBao's nightly snapshot (AFK-5072)", () => {
  it("reads ok for a success within the window, and bad once the last is older or there was none", () => {
    expect(judgeSnapshot(snapshot(6.5), NOW)).toMatchObject({ bad: false, label: "OpenBao's nightly snapshot succeeded at 2026-11-07 02:30 UTC" });
    // 28 Oct 2026: the night's run failed, so the last success is the night before's.
    expect(judgeSnapshot(snapshot(30.5), NOW)).toMatchObject({ bad: true, label: "OpenBao's nightly snapshot last succeeded at 2026-11-06 02:30 UTC, 30 h ago" });
    expect(judgeSnapshot(snapshot(null), NOW)).toMatchObject({ bad: true, label: "OpenBao's nightly snapshot has never succeeded" });
    const runbook = String(judgeSnapshot(snapshot(30.5), NOW).details?.runbook);
    expect(runbook).toMatch(/pod log, which no session reads .*, so only a person's kubectl reads it/);
    // The weekly restore check proves a snapshot restores (AFK-5749).
    expect(runbook).toMatch(/CronJob openbao-restore-check .* restores the newest snapshot into a throwaway OpenBao/);
  });

  it("reads ok for a CronJob made within the window that has had no run yet", () => {
    expect(judgeSnapshot(snapshot(null, 3), NOW)).toMatchObject({ bad: false, label: "OpenBao has had no nightly snapshot yet" });
  });
});

describe("what a group may carry (AFK-5072)", () => {
  it("takes addresses and secrets out of a status's words, then cuts them", () => {
    const said = plain(
      "barman-cloud-backup: s3://pg-store/afk-pg/base failed; https://store.blob.core.windows.net/afk-pg?sv=2024&sig=abc123 refused; AccountKey=" +
        "A".repeat(86) +
        "== and token ghp_" +
        "a".repeat(36),
    );
    expect(said).not.toMatch(/s3:\/\/|blob\.core|sig=|AAAAAAAA|ghp_a/);
    expect(said).toMatch(/<address> failed; <address> refused/);
    expect(plain("x".repeat(900))).toHaveLength(500);
    expect(plain("")).toBeNull();
  });

  it("carries a Backup's error only through that, and reads the reader's own refusal per part", () => {
    const { readings, errors } = readBackupsAnswer(
      answer({
        "afk-pg": {
          cluster: { createdAt: hours(400), conditions: [{ type: "ContinuousArchiving", status: "True" }], destinationPath: "s3://pg-store" },
          backups: [{ name: "b1", phase: "failed", startedAt: hours(7), error: "upload to s3://pg-store/x failed", destinationPath: "s3://pg-store" }],
        },
        openbao: { error: "/apis/batch/v1/namespaces/openbao/cronjobs/openbao-snapshot answered 403" },
      }),
    );
    expect(JSON.stringify(readings)).not.toMatch(/s3:\/\//);
    expect(readings["afk-pg"]?.backups[0]).toMatchObject({ name: "b1", error: "upload to <address> failed" });
    expect(errors).toEqual({ openbao: "/apis/batch/v1/namespaces/openbao/cronjobs/openbao-snapshot answered 403" });
  });

  it("reads the parts the chart names", () => {
    expect(backupPartsOf(undefined)).toEqual(["afk-pg", "openbao"]);
    expect(backupPartsOf("openbao")).toEqual(["openbao"]);
    expect(backupPartsOf("afk-pg,openbao,else")).toEqual(["afk-pg", "openbao"]);
  });
});

describe("the reader's silence (AFK-5072)", () => {
  it("says nothing before the reader has had its time, and reads its silence as bad after, for each part", async () => {
    expect(hubBackupsReadings(null, NOW, BOTH)).toEqual([]);
    await readHubBackups(URL_, BOTH, NOW, refused);
    expect(hubBackups()?.errors).toEqual({ "afk-pg": expect.stringMatching(/ECONNREFUSED/), openbao: expect.stringMatching(/ECONNREFUSED/) });
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    expect(hubBackupsReadings(hubBackups(), at(HUB_BACKUPS_SILENT_MS - 1), BOTH)).toEqual([]);
    const silent = hubBackupsReadings(hubBackups(), at(HUB_BACKUPS_SILENT_MS), BOTH);
    expect(silent.map((r) => [r.groupKey, r.bad, r.label])).toEqual([
      ["hub-backups:afk-pg", true, "afk-pg's base backups unread since 2026-11-07 09:00 UTC"],
      ["hub-backups:openbao", true, "OpenBao's snapshots unread since 2026-11-07 09:00 UTC"],
    ]);
    expect(String(silent[0].details?.runbook)).toMatch(/Role or RoleBinding.*`hub` delivery/);
  });

  it("keeps a part's last answer until it is too old, and reads one part silent where the reader can't read it", async () => {
    await readHubBackups(URL_, BOTH, NOW, json(answer({ "afk-pg": pg([backup("b1", "completed", 7)]), openbao: snapshot(6.5) })));
    const later = new Date(NOW.getTime() + 5 * 60_000);
    await readHubBackups(URL_, BOTH, later, json(answer({ "afk-pg": pg([backup("b1", "completed", 7)]), openbao: { error: "…openbao-snapshot answered 403" } })));
    expect(hubBackups()?.errors).toEqual({ openbao: "…openbao-snapshot answered 403" });
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    expect(hubBackupsReadings(hubBackups(), at(25 * 60_000), BOTH).map((r) => r.bad)).toEqual([false, false]);
    expect(hubBackupsReadings(hubBackups(), at(HUB_BACKUPS_SILENT_MS + 1), BOTH).map((r) => [r.groupKey, r.bad])).toEqual([
      ["hub-backups:afk-pg", false],
      ["hub-backups:openbao", true],
    ]);
  });

  it("reads a part the reader leaves out of its answer as unread, and reads silent from the start where no reader is named", async () => {
    await readHubBackups(URL_, BOTH, NOW, json(answer({ openbao: snapshot(6.5) })));
    expect(hubBackups()?.errors).toEqual({ "afk-pg": "the reader named no afk-pg" });
    delete g.__afkHubBackups;
    await readHubBackups(undefined, BOTH, NOW, json(answer({ openbao: snapshot(6.5) })));
    expect(hubBackups()?.parts).toEqual({});
    expect(hubBackups()?.errors.openbao).toBe("no reader is named");
  });

  it("reads no group for a part the chart doesn't name", async () => {
    await readHubBackups(URL_, ["openbao"], NOW, json(answer({ openbao: snapshot(6.5) })));
    expect(hubBackupsReadings(hubBackups(), new Date(NOW.getTime() + HUB_BACKUPS_SILENT_MS * 4), ["openbao"]).map((r) => r.groupKey)).toEqual([
      "hub-backups:openbao",
    ]);
  });
});

describe("the hub_backups source on the alert poll (AFK-5072)", () => {
  /** A product with its ops manager on and the source, swept as the hub's leader sweeps it, with each wake's message kept. */
  const poll = async () => {
    const product = await createProduct(`backups ${Math.random()}`);
    await setProductRole(product.id, "ops_manager", true);
    const source = await upsertAlertSource({ productId: product.id, kind: "hub_backups", label: "The hub's backups" });
    const woken: string[] = [];
    const w: AlertPollWorld = {
      listActiveProducts: async () => (await listProducts("active")).filter((p) => p.id === product.id),
      listAlertSources,
      listAlertGroupStates,
      recordAlertReading,
      markAlertGroupWoken,
      collect: async (s) => await collectFromCredentials(s),
      tell: async (_productId, say, settled) => {
        const said = await say(null);
        if (!said) return { dropped: true };
        woken.push(String(said.message));
        const r = { woke: `s${woken.length}` };
        await settled(r);
        return r;
      },
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    const sweep = async (m: number, body: object) => {
      const at = new Date(NOW.getTime() + m * 60_000);
      vi.setSystemTime(at);
      await readHubBackups(URL_, BOTH, at, json(body));
      await sweepAlertPoll(at, w);
    };
    const states = async () =>
      Object.fromEntries((await listAlertGroupStates(product.id)).filter((s) => s.sourceId === source.id).map((s) => [s.groupKey, [s.state, s.lastWokenState]]));
    return { woken, sweep, states };
  };

  it("wakes the ops manager once a failed snapshot night persists, and again when a night succeeds", async () => {
    const { woken, sweep, states } = await poll();
    const good = answer({ "afk-pg": pg([backup("b1", "completed", 7)]), openbao: snapshot(6.5) });
    for (const m of [0, 5]) await sweep(m, good);
    expect(await states()).toMatchObject({ "hub-backups:afk-pg": ["ok", null], "hub-backups:openbao": ["ok", null] });
    expect(woken).toEqual([]);

    const failed = answer({ "afk-pg": pg([backup("b1", "completed", 7)]), openbao: snapshot(30.5) });
    for (const m of [10, 15, 20, 25]) await sweep(m, failed);
    expect(await states()).toMatchObject({ "hub-backups:afk-pg": ["ok", null], "hub-backups:openbao": ["bad", "bad"] });
    expect(woken).toHaveLength(1);

    for (const m of [30, 35, 40]) await sweep(m, good);
    expect(await states()).toMatchObject({ "hub-backups:openbao": ["ok", "ok"] });
    expect(woken).toHaveLength(2);
  });

  /**
   * Tonight's run as CloudNativePG shows it, minute by minute from NOW: made
   * at 0, started a minute later, and from minute 62 failed or completed.
   */
  const night = (m: number, ends: "failed" | "completed") => {
    const at = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();
    const b2: PgBackup =
      m < 1
        ? { name: "b2", phase: "started", createdAt: at(0), startedAt: null, stoppedAt: null, error: null }
        : m < 62
          ? { name: "b2", phase: "running", createdAt: at(0), startedAt: at(1), stoppedAt: null, error: null }
          : { name: "b2", phase: ends, createdAt: at(0), startedAt: at(1), stoppedAt: at(62), error: ends === "failed" ? "exit status 4" : null };
    const lastBackup = m < 62 ? "BackupStarted" : ends === "failed" ? "LastBackupFailed" : "LastBackupSucceeded";
    return answer({ "afk-pg": pg([b2, backup("b1", "completed", 23)], { lastBackup }), openbao: snapshot(6.5) });
  };
  const RUN = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75];

  it("wakes nobody through a night's run that completes (AFK-5954)", async () => {
    const { woken, sweep, states } = await poll();
    for (const m of RUN) await sweep(m, night(m, "completed"));
    expect(await states()).toMatchObject({ "hub-backups:afk-pg": ["ok", null] });
    expect(woken).toEqual([]);
  });

  it("wakes the ops manager once for a run that reads under way and then fails (AFK-5954)", async () => {
    const { woken, sweep, states } = await poll();
    for (const m of RUN) await sweep(m, night(m, "failed"));
    expect(await states()).toMatchObject({ "hub-backups:afk-pg": ["bad", "bad"] });
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatch(/b2 failed/);
  });
});

describe("the scheduled export (AFK-10245)", () => {
  const EXPORT = ["export"] as const;
  const noFetch = (async () => {
    throw new Error("the reader was asked");
  }) as unknown as typeof fetch;
  const reads = (lastSuccessfulH: number | null, createdH = 400) => async () => snapshot(lastSuccessfulH, createdH);

  it("reads ok within 36 hours of its last success, and bad after, or where it never succeeded", () => {
    expect(judgeExport(snapshot(6), NOW)).toMatchObject({ bad: false, label: "The nightly export succeeded at 2026-11-07 03:00 UTC" });
    // A Mac that slept through one night's run still reads ok the morning after.
    expect(judgeExport(snapshot(30), NOW)).toMatchObject({ bad: false });
    expect(judgeExport(snapshot(37), NOW)).toMatchObject({ bad: true, label: "The nightly export last succeeded at 2026-11-05 20:00 UTC, 37 h ago" });
    expect(judgeExport(snapshot(null), NOW)).toMatchObject({ bad: true, label: "The nightly export has never succeeded" });
    expect(judgeExport(snapshot(null, 3), NOW)).toMatchObject({ bad: false, label: "The nightly export has had no run yet" });
    expect(String(judgeExport(snapshot(37), NOW).details?.runbook)).toMatch(/CronJob afk-export.*kubectl -n afk logs/);
  });

  it("is watched where the chart names it, beside the reader's parts only where a reader is named", () => {
    expect(watchedParts({ AFK_HUB_EXPORT: "afk-export" })).toEqual(["export"]);
    expect(watchedParts({ AFK_HUB_BACKUPS_URL: URL_, AFK_HUB_BACKUPS_PARTS: "openbao", AFK_HUB_EXPORT: "afk-export" })).toEqual(["openbao", "export"]);
    expect(watchedParts({ AFK_HUB_BACKUPS_URL: URL_ })).toEqual(["afk-pg", "openbao"]);
    expect(watchedParts({})).toEqual([]);
    // The reader never names the export: the server reads it itself.
    expect(backupPartsOf("afk-pg,openbao,export")).toEqual(["afk-pg", "openbao"]);
  });

  it("reads its CronJob in the server's own namespace, from the API server, without the reader", async () => {
    const asked: string[] = [];
    const cronJob = { metadata: { name: "afk-export", creationTimestamp: hours(400) }, spec: {}, status: { lastScheduleTime: hours(6), lastSuccessfulTime: hours(6) } };
    const r = await readExportCronJob("afk-export", async (p) => (asked.push(p), cronJob));
    expect(asked).toEqual(["/apis/batch/v1/namespaces/afk/cronjobs/afk-export"]);
    expect(r).toEqual({ cronJob: { createdAt: hours(400), lastScheduleTime: hours(6), lastSuccessfulTime: hours(6) } });
    await expect(readExportCronJob("afk-export", async () => null)).rejects.toThrow("CronJob afk-export isn't there");

    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(6));
    expect(hubBackups()?.errors).toEqual({});
    expect(hubBackupsReadings(hubBackups(), NOW, EXPORT).map((x) => [x.groupKey, x.bad])).toEqual([["hub-backups:export", false]]);
  });

  it("reads its CronJob silent once it can't be read for half an hour", async () => {
    await readHubBackups(undefined, EXPORT, NOW, noFetch, async () => {
      throw new Error("cronjobs.batch \"afk-export\" is forbidden");
    });
    expect(hubBackups()?.errors.export).toMatch(/forbidden/);
    expect(hubBackupsReadings(hubBackups(), new Date(NOW.getTime() + HUB_BACKUPS_SILENT_MS), EXPORT)[0]).toMatchObject({
      groupKey: "hub-backups:export",
      bad: true,
      label: "The nightly export's CronJob unread since 2026-11-07 09:00 UTC",
    });
  });

  it("lists an alert in the Inbox while it reads bad, and none while it reads ok or isn't watched", async () => {
    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(6));
    expect(hubExportAlert(hubBackups(), NOW, EXPORT)).toBeNull();
    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(40));
    expect(hubExportAlert(hubBackups(), NOW, EXPORT)).toMatchObject({ key: "alert:hub-export", kind: "alert", product: null, from: { lead: "afk" }, alert: { id: "hub-export" } });
    expect(hubExportAlert(hubBackups(), NOW, ["afk-pg", "openbao"])).toBeNull();
    // Never read yet: no alert before the silence has had its half hour.
    delete g.__afkHubBackups;
    expect(hubExportAlert(null, NOW, EXPORT)).toBeNull();
  });

  // Each state the alert can be in before it lifts has words of its own, durations counted at the read (AFK-10878).
  it("words a success too old as how long since it, and what lifts it", async () => {
    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(40));
    const item = hubExportAlert(hubBackups(), NOW, EXPORT);
    expect(item).toMatchObject({ title: "No nightly export has succeeded for 40 hours", snippet: "No archive written for 40 hours.", at: hours(40) });
    expect(item?.alert?.body).toEqual([
      "The nightly export runs on a schedule into the backups folder, and hasn't succeeded for 40 hours, so a restore from its newest archive would lose everything since that archive was written.",
      expect.stringMatching(/^The nightly export is CronJob afk-export .*kubectl -n afk logs job/),
      "This leaves the Inbox once a scheduled run succeeds.",
    ]);
    // Counted again at each read.
    expect(hubExportAlert(hubBackups(), new Date(NOW.getTime() + 25 * 60_000), EXPORT)?.title).toBe("No nightly export has succeeded for 40 hours");
  });

  it("words an export that never succeeded without a last success to lose from", async () => {
    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(null, 52));
    const item = hubExportAlert(hubBackups(), NOW, EXPORT);
    expect(item).toMatchObject({ title: "The nightly export hasn't succeeded once in 52 hours", snippet: "No archive written yet.", at: hours(52) });
    expect(item?.alert?.body).toEqual([
      "The nightly export has been on its schedule for 52 hours, into the backups folder, and no run of it has succeeded, so there is no archive to restore from yet.",
      expect.stringMatching(/^The nightly export is CronJob afk-export /),
      "This leaves the Inbox once a scheduled run succeeds.",
    ]);
    expect(item?.alert?.body.join(" ")).not.toMatch(/last success/);
  });

  it("words its CronJob unread as how long afk hasn't read it, with the newest success it read, and the server's own runbook", async () => {
    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(7));
    const later = new Date(NOW.getTime() + 45 * 60_000);
    await readHubBackups(undefined, EXPORT, later, noFetch, async () => {
      throw new Error('cronjobs.batch "afk-export" is forbidden');
    });
    const item = hubExportAlert(hubBackups(), later, EXPORT);
    expect(item).toMatchObject({ title: "afk hasn't read the nightly export's CronJob for 45 minutes", snippet: "The newest success afk read is 7 hours old.", at: NOW.toISOString() });
    const body = item?.alert?.body ?? [];
    expect(body[0]).toBe(
      "afk's server reads the nightly export's CronJob every 5 minutes, and hasn't read it for 45 minutes, so afk doesn't know what the export has done since. The newest success it read is 7 hours old. Its last read failed: cronjobs.batch \"afk-export\" is forbidden.",
    );
    expect(body[1]).toMatch(/AFK_HUB_EXPORT.*Role afk-hub-export.*`hub backups: export:`/);
    expect(body[1]).not.toMatch(/afk-backup-reader|openbao/);
    expect(body[2]).toBe("This leaves the Inbox once afk reads the CronJob again and finds a success within 36 hours.");
    expect(body.join(" ")).not.toMatch(/archive|36 hours,|over 36/);
    // The ops manager's reading of it takes the same runbook.
    expect(hubBackupsReadings(hubBackups(), later, EXPORT)[0].details?.runbook).toBe(body[1]);
  });

  it("words its CronJob unread since the server started, where afk never read it, and where it read no success", async () => {
    await readHubBackups(undefined, EXPORT, NOW, noFetch, async () => {
      throw new Error("no route to the API server");
    });
    const hourOn = new Date(NOW.getTime() + 60 * 60_000);
    const never = hubExportAlert(hubBackups(), hourOn, EXPORT);
    expect(never).toMatchObject({ title: "afk hasn't read the nightly export's CronJob for 1 hour", snippet: "afk has read no success of it.", at: NOW.toISOString() });
    expect(never?.alert?.body[0]).toMatch(/It hasn't read it since the server started\. Its last read failed: no route to the API server\.$/);

    delete g.__afkHubBackups;
    await readHubBackups(undefined, EXPORT, NOW, noFetch, reads(null, 3));
    const none = hubExportAlert(hubBackups(), hourOn, EXPORT);
    expect(none).toMatchObject({ title: "afk hasn't read the nightly export's CronJob for 1 hour", snippet: "afk has read no success of it." });
    expect(none?.alert?.body[0]).toMatch(/It has read no success of it\.$/);
  });
});
