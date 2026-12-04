import { carryingActs, type ClockSpec } from "./clock";
import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { guardrailSweep } from "./guardrails/hold";
import { deliveryVerdictSweep } from "./delivery/verdict-holds";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { lastCheckRun } from "./store/bound/landings";
import { getTodo, listProducts, updateProductRepo } from "./store/bound/products";
import { deleteSetting, getSetting, setSettingQuietly } from "./store/bound/settings";
import type { Product, ProductRepo } from "./domain/products";
import type { CheckRun, Landing } from "./domain/chrome-status";
import type { CheckRunState } from "./domain/releases";
import type { RoleJob } from "./domain/jobs";
import { opsHeard, roleTeller, tellOpsManager, type OpsSettled, type OpsTell } from "./ops-tell";
import { withStamp, type ToldEvent } from "./told-stamp";
import { CHECKS_PATH, parseChecks, scheduledChecks } from "./checks";
import { bareRepoPath, prepareBare } from "./git-remote";
import { driftError, driftOf, queueScheduledCheck, releaseTick, syncDocsStore, takeOverLandings } from "./lander";
import type { RecordDrift } from "./lander-types";
import { placeFor } from "./check-place";
import { checkoutTask, driftTask, queueMethodTask, scheduledCheckFailedTask, scheduledCheckNewlyFailingTask, uncheckedMergeTask } from "./wakes";
import type { PlatformText } from "./platform-text";
import type { InFlightKind } from "./takeover-types";
import { log } from "./log";
import { failingFiles } from "./failing-files";
import { checkoutFromBare, type ReadRecordMain } from "./product-workspace";
import { anotherClientNames } from "./fence";
import type { CheckoutRefusal } from "./product-workspace-types";
import { methodWords } from "./pull-requests/record";

/**
 * The lander's sweep (AFK-648, ADR 0059), on two clocks of one tick:
 *
 * - **Pruning.** The lander deletes a branch as it lands it. A todo that
 *   closed without landing (won't do, or work landed some other way) leaves
 *   its `s/<ref>/` namespace on afk's remote, so a todo closed more than
 *   {@link PRUNE_GRACE_MS} ago has its namespace dropped. The grace is so a
 *   revived Do still finds its work. A product session's namespace (an
 *   exploration's, a role's) names no todo, and is left alone.
 * - **Releases** (AFK-1060). A repo with a release branch has its open
 *   release settled and the next cut (`releases.ts`).
 * - **docs/store** (AFK-1463). A repo whose main carries the export of its
 *   product's documents has it re-exported, and lands what changed.
 * - **Checkouts** (AFK-3943). A repo with no workspace checkout gets one,
 *   cloned from its bare repo on afk's remote (`restoreCheckouts`).
 * - **Scheduled checks.** Each repo on the lander has the checks main's
 *   `.afk/checks.yaml` marks `on: schedule` run once `every` has passed since
 *   the last run, recorded beside landings' runs. A failed one is told to
 *   the tech lead, else the ops manager, once a failing streak (AFK-9583).
 *
 * At boot it marks the landings a previous lifetime left in flight as
 * interrupted, and, on a Mac, removes that lifetime's containers. A hub runs
 * it too: its checks run in cells (AFK-812).
 */

const exec = promisify(execFile);

export const LANDER_SWEEP_MS = 10 * 60_000;
export const PRUNE_GRACE_MS = 3 * 24 * 3_600_000;

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, timeout: 60_000, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout.trim();
}

/** The todo refs that have a namespace on a bare repo, each with its refs. */
export async function namespaces(bare: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const listing = await git(["for-each-ref", "--format=%(refname)", "refs/heads/s/"], bare).catch(() => "");
  for (const refname of listing.split("\n").filter(Boolean)) {
    const ns = refname.split("/")[3];
    if (!ns) continue;
    out.set(ns, [...(out.get(ns) ?? []), refname]);
  }
  return out;
}

/** Drop the namespaces of todos closed more than the grace ago, in one bare repo. What went. */
export async function pruneClosed(bare: string, now = Date.now()): Promise<string[]> {
  const dropped: string[] = [];
  for (const [ns, refs] of await namespaces(bare)) {
    if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(ns)) continue;
    const todo = await getTodo(ns);
    if (!todo || todo.state !== "closed" || !todo.closedAt) continue;
    if (now - Date.parse(todo.closedAt) < PRUNE_GRACE_MS) continue;
    for (const ref of refs) await git(["update-ref", "-d", ref], bare).catch(() => {});
    dropped.push(ns);
  }
  return dropped;
}

/** The setting that holds the foreign tip last raised for a repo. */
export const driftRaisedKey = (productId: string, repoName: string) => `record_drift_raised:${productId}/${repoName}`;

/**
 * Raise something to the product's ops manager, or the role `how.job`
 * names, through the one door (AFK-4905), stamping `key` with `value` once the words are told or woken,
 * or where the product has no ops manager (logged, once): `say` reads the
 * stamp first, so a run held for a turn end says nothing already raised.
 * A refusal stamps nothing, so the next tick tries again; a session that
 * never comes up clears the stamp, here or at a restart's boot (AFK-5305).
 */
async function raiseOnce(
  tell: OpsTell,
  product: Product,
  how: { key: string; label: string; job?: RoleJob },
  stamp: { key: string; value: string },
  words: () => { message: PlatformText; event: { type: ToldEvent; payload: unknown } },
  off: () => void,
): Promise<void> {
  await tell(
    product.id,
    how,
    async () => {
      if ((await getSetting(stamp.key)) === stamp.value) return null;
      // The stamp rides on the event, so a restart that takes the session before its first turn clears it (AFK-5305).
      const said = words();
      return { ...said, event: withStamp(said.event.type, said.event.payload, { kind: "setting", ...stamp }) };
    },
    async (r: OpsSettled) => {
      if ("refused" in r && r.refused === "start-failed") {
        if ((await getSetting(stamp.key)) === stamp.value) await deleteSetting(stamp.key);
        return;
      }
      if (opsHeard(r)) log.info("lander", `${product.slug}: ${"told" in r ? `told the live ${how.job ?? "ops_manager"} ${r.told}` : `woke ${how.job ?? "ops_manager"} ${r.woke ?? "(quietly)"}`} of ${how.label.toLowerCase()}`);
      else if ("refused" in r && r.refused === "role-off") off();
      else return;
      await setSettingQuietly(stamp.key, stamp.value);
    },
  );
}

/**
 * Read one repo's git of record against afk's main, and raise a foreign tip
 * not raised before, through the ops manager's door (AFK-4905). A wake
 * refused stamps nothing, so the next tick tries again; a product without
 * an ops manager has it logged, once. The suite stands in for the door.
 */
export async function checkDrift(product: Product, repo: ProductRepo, tell: OpsTell = tellOpsManager): Promise<RecordDrift | null> {
  const drift = await driftOf(product, repo);
  // Through pull requests afk's main follows main on GitHub where it can fast-forward (AFK-10413): only a main it can't is raised.
  if (!drift || (drift.pullRequests && drift.catchUp)) return null;
  const key = driftRaisedKey(product.id, repo.name);
  if ((await getSetting(key)) === drift.record) return drift;
  await raiseOnce(
    tell,
    product,
    { key: `record-drift:${repo.name}`, label: "Git of record drift" },
    { key, value: drift.record },
    () => ({
      message: driftTask(product, drift, driftError(drift)),
      event: { type: "record_drift", payload: { repo: repo.name, record: drift.record, count: drift.count } },
    }),
    () => log.warn("lander", `${product.slug}/${repo.name}: ${driftError(drift)} (no ops manager to raise it to)`),
  );
  return drift;
}

/** The setting that holds an unchecked merge's landing once told (AFK-10411). */
export const uncheckedMergeKey = (landingId: string) => `unchecked_merge:${landingId}`;

/**
 * Tell the ops manager, once, of a merge on GitHub that put on main
 * something other than what afk checked (AFK-10411, F3 and F4 of
 * AFK-10372's plan): its commits are ones afk didn't land, and the repo's
 * landings stop on them until a person brings main back in line.
 */
export async function raiseUncheckedMerge(product: Product, repo: ProductRepo, landing: Landing, tell: OpsTell = tellOpsManager): Promise<void> {
  const key = uncheckedMergeKey(landing.id);
  if (await getSetting(key)) return;
  await raiseOnce(
    tell,
    product,
    { key: `unchecked-merge:${repo.name}`, label: "Unchecked merge on GitHub" },
    { key, value: landing.id },
    () => ({
      message: uncheckedMergeTask(product, repo, landing),
      event: { type: "unchecked_merge", payload: { repo: repo.name, landing: landing.id, ref: landing.ref } },
    }),
    () => log.warn("lander", `${product.slug}/${repo.name}: landing ${landing.id} merged on GitHub unchecked (no ops manager to tell)`),
  );
}

/** The setting that holds the queue's method and the repo's, once told for a repo (AFK-10417). */
export const queueMethodKey = (productId: string, repoName: string) => `queue_method:${productId}/${repoName}`;

/**
 * Tell the ops manager, once for each pair of methods, that main's merge
 * queue merges a repo's pull requests by another method than the repo's
 * (AFK-10417, AFK-10372's answer): afk holds each landing as its own step
 * rather than queue a merge it can't read as checked, and the cause is the
 * repo's configuration, never the Do's change.
 */
export async function raiseQueueMethod(product: Product, repo: ProductRepo, landing: Landing, queue: string, method: string, tell: OpsTell = tellOpsManager): Promise<void> {
  const key = queueMethodKey(product.id, repo.name);
  const value = `${queue}/${method}`;
  if ((await getSetting(key)) === value) return;
  await raiseOnce(
    tell,
    product,
    { key: `queue-method:${repo.name}`, label: "Merge queue's method" },
    { key, value },
    () => ({
      message: queueMethodTask(product, repo, landing, queue, method),
      event: { type: "queue_method", payload: { repo: repo.name, landing: landing.id, ref: landing.ref, queue, method } },
    }),
    () => log.warn("lander", `${product.slug}/${repo.name}: main's merge queue merges by ${methodWords(queue)}, not ${methodWords(method)} (no ops manager to tell)`),
  );
}

/**
 * The setting that holds a scheduled check's failing streak on a repo's
 * main, once told: the run that began it and the files told so far
 * (`ScheduledStamp`).
 */
export const scheduledFailedKey = (productId: string, repoName: string, check: string) => `scheduled_check_failed:${productId}/${repoName}/${check}`;

/** A failing streak as its stamp holds it: the run first told, and every failing file told since (AFK-12919). */
interface ScheduledStamp {
  run: string;
  files: string[];
}

/** A stamp's value as read; one written before AFK-12919, a bare run id, told no file. */
function readScheduledStamp(value: string | null): ScheduledStamp | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ScheduledStamp>;
    if (typeof parsed?.run === "string" && Array.isArray(parsed.files)) return { run: parsed.run, files: parsed.files.filter((f) => typeof f === "string") };
  } catch {
    // A bare run id, below.
  }
  return { run: value, files: [] };
}

/** Who hears a failed scheduled check: the tech lead, else the ops manager (AFK-9583). */
const SCHEDULED_OWNERS: readonly RoleJob[] = ["tech_lead", "ops_manager"];

/**
 * What each state of a scheduled check's run says of main: a failure, told
 * in these words; a pass, which ends the streak; or nothing, for a run still
 * going or one the line itself ended (interrupted at a restart, stopped,
 * skipped), which neither tells nor ends a streak.
 */
const SCHEDULED_READS: Record<CheckRunState, { failed: string } | "passed" | null> = {
  running: null,
  passed: "passed",
  failed: { failed: "failed" },
  timed_out: { failed: "timed out" },
  error: { failed: "could not run" },
  interrupted: null,
  skipped: null,
  stopped: null,
};

/**
 * Read a scheduled check's newest run on a repo's main (AFK-9583). One that
 * failed, timed out or couldn't run is told, through the door, to the tech
 * lead, else the ops manager, once a failing streak, and again where it
 * fails a test file the streak's tells haven't named (AFK-12919), read from
 * its output's closing summary (`failingFiles`): the stamp holds the run
 * that began the streak and the files told, and a passing run takes it off,
 * so the next failure is told again. A wake refused stamps nothing, so the
 * next tick tries again; with neither role on it is logged, once. A run
 * still going, or one the line ended, is left alone (`SCHEDULED_READS`).
 * Only the newest row is read, so of a sharded check, one shard.
 */
export async function checkScheduledRun(product: Product, repo: ProductRepo, run: CheckRun | null, teller: (job: RoleJob) => OpsTell = roleTeller): Promise<void> {
  const read = run ? SCHEDULED_READS[run.state] : null;
  if (!run || !read) return;
  const key = scheduledFailedKey(product.id, repo.name, run.name);
  const stamped = await getSetting(key);
  if (read === "passed") {
    if (stamped) await deleteSetting(key);
    return;
  }
  const told = nextTell(readScheduledStamp(stamped), run);
  if (!told) return;
  const { stamp, again } = told;
  const job = SCHEDULED_OWNERS.find((r) => product.rolesOn.includes(r)) ?? SCHEDULED_OWNERS[0];
  await raiseOnce(
    teller(job),
    product,
    { key: `scheduled-check:${repo.name}/${run.name}`, label: "Scheduled check failed", job },
    { key, value: JSON.stringify(stamp) },
    () => ({
      message: again ? scheduledCheckNewlyFailingTask(product, repo, run, { how: read.failed, ...again }) : scheduledCheckFailedTask(product, repo, run, read.failed),
      event: { type: "scheduled_check_failed", payload: { repo: repo.name, check: run.name, sha: run.sha, run: run.id, state: run.state, ...again } },
    }),
    () => log.warn("lander-sweep", `${product.slug}/${repo.name}: scheduled check ${run.name} ${run.state} at ${run.sha.slice(0, 7)}${again ? `, newly failing ${again.newly.join(", ")}` : ""} (no tech lead or ops manager to tell)`),
  );
}

/**
 * What a failed run tells of its streak, if anything (AFK-12919): the
 * streak's first tell where none stands, a tell again where it fails a file
 * the stamp's set lacks, naming the streak's first run, or nothing; and the
 * stamp to write once told, its set grown by every file the run fails.
 */
function nextTell(streak: ScheduledStamp | null, run: CheckRun): { stamp: ScheduledStamp; again: { firstRun: string; newly: string[] } | null } | null {
  const failing = failingFiles(run.output);
  if (!streak) return { stamp: { run: run.id, files: failing }, again: null };
  const newly = failing.filter((f) => !streak.files.includes(f));
  if (newly.length === 0) return null;
  return { stamp: { run: streak.run, files: [...streak.files, ...newly].sort() }, again: { firstRun: streak.run, newly } };
}

const unreadRecord: ReadRecordMain = async () => false;

/** The setting that holds the reason last raised for a repo the sweep couldn't make a checkout for. */
export const checkoutRaisedKey = (productId: string, repoName: string) => `checkout_raised:${productId}/${repoName}`;

/**
 * Every live repo of every active product with no checkout gets one from its
 * bare repo on afk's remote (AFK-3943), on each tick until it has one, so
 * the rest of the tick sweeps it too. Archived repos, and an unmanaged
 * product's mirrors, are left alone. One the
 * sweep can't make is raised to the product's ops manager once per reason,
 * as drift is, through its door (AFK-4905): a wake refused stamps nothing,
 * so the next tick tries again; a product without one has it logged, once.
 * The stamp goes once the checkout stands. What was made, as `slug/repo`.
 * Where another client's product names the repo's place, the git of record
 * isn't read as afk's App, and the checkout comes from the bare alone.
 */
export async function restoreCheckouts(
  opts: { tell?: OpsTell; readRecord?: ReadRecordMain } = {},
): Promise<string[]> {
  const tell = opts.tell ?? tellOpsManager;
  const made: string[] = [];
  const everyone = await listProducts();
  for (const product of await listProducts("active")) {
    // An unmanaged product's repos are mirrors, read from afk's remote and never checked out (AFK-2651).
    if (product.managed === false) continue;
    for (const repo of product.repos) {
      const key = checkoutRaisedKey(product.id, repo.name);
      if (repo.cloned) {
        if (await getSetting(key)) await deleteSetting(key);
        continue;
      }
      // Another client's repo is never read as afk's App (AFK-7629), so its record goes unread.
      const readRecord = anotherClientNames(product, repo.remoteUrl, everyone) ? unreadRecord : opts.readRecord;
      const refusal = await checkoutFromBare(repo, bareRepoPath(product.slug, repo.name), readRecord);
      if (!refusal) {
        // `cloned` is read from disk inside a cached read of the product, which
        // only a write to its rows evicts: writing the row back is that write.
        await updateProductRepo(product.id, repo.name, {});
        await deleteSetting(key);
        made.push(`${product.slug}/${repo.name}`);
        continue;
      }
      if ((await getSetting(key)) === refusal.reason) continue;
      await raiseOnce(
        tell,
        product,
        { key: `checkout:${repo.name}`, label: "No checkout" },
        { key, value: refusal.reason },
        () => ({ message: checkoutTask(product, repo, refusal), event: { type: "checkout_refused", payload: { repo: repo.name, reason: refusal.reason } } }),
        () => log.warn("lander-sweep", `${product.slug}/${repo.name} has no checkout, and the sweep can't make one: ${refusal.reason} (no ops manager to raise it to)`),
      );
    }
  }
  if (made.length > 0) log.info("lander-sweep", `made checkouts from afk's remote: ${made.join(", ")}`);
  return made;
}

/** The repos whose git of record is being read, so a slow queue never stacks a second read. */
const readingRecord = new Set<string>();
/** The repos whose release loop is running, likewise. */
const releasing = new Set<string>();
/** The repos whose docs export is being made, likewise. */
const exporting = new Set<string>();

/** One tick: prune, read each git of record, then queue every scheduled check that is due. */
export async function landerSweepTick(now = Date.now()): Promise<void> {
  // A held guardrail change's wakes and its Do's answer, where one didn't go out (AFK-1004).
  // Each carries a Do's held change forward, so the tier makes them too (AFK-2459, AFK-2863).
  await carryingActs(() => guardrailSweep()).catch((e) => log.warn("lander-sweep", "guardrail sweep", e));
  await carryingActs(() => deliveryVerdictSweep()).catch((e) => log.warn("lander-sweep", "delivery verdict sweep", e));
  // A repo with no checkout gets one from afk's remote first (AFK-3943), so this tick sweeps it too.
  await restoreCheckouts().catch((e) => log.warn("lander-sweep", "making checkouts", e));
  for (const product of await listProducts("active")) {
    for (const repo of product.repos) {
      const bare = bareRepoPath(product.slug, repo.name);
      if (!existsSync(/*turbopackIgnore: true*/ bare)) continue;
      try {
        const dropped = await pruneClosed(bare, now);
        if (dropped.length > 0) log.info("lander-sweep", `lander pruned ${product.slug}/${repo.name}: ${dropped.map((d) => `s/${d}/`).join(", ")}`);
      } catch (e) {
        log.warn("lander-sweep", `lander pruning ${product.slug}/${repo.name} failed`, e);
      }
      if (!repo.lander || !repo.cloned) continue;
      // In a clone of its own, off the repo's queue (AFK-4974), and still
      // never awaited here: one repo's slow record must not hold up the others' sweep.
      const reading = `${product.id}/${repo.name}`;
      if (repo.autoPush && repo.remoteUrl && !readingRecord.has(reading)) {
        readingRecord.add(reading);
        void checkDrift(product, repo)
          .catch((e) => log.warn("lander-sweep", `lander reading ${product.slug}/${repo.name}'s git of record failed`, e))
          .finally(() => readingRecord.delete(reading));
      }
      // A repo releasing into a protected main (AFK-1060): settle the open
      // release and cut the next, on the repo's queue, since it writes a release
      // branch; it reads the record through its own host, whatever the drift read does.
      if (repo.releaseBranch && repo.autoPush && repo.remoteUrl && !releasing.has(reading)) {
        releasing.add(reading);
        void releaseTick(product, repo)
          .then((step) => {
            if (step.state !== "off" && step.state !== "idle" && step.state !== "waiting") log.info("lander-sweep", `release ${product.slug}/${repo.name}: ${step.state}`);
          })
          .catch((e) => log.warn("lander-sweep", `release ${product.slug}/${repo.name} failed`, e))
          .finally(() => releasing.delete(reading));
      }
      // The store's documents into main's docs/store/ (AFK-1463), staged in a
      // clone of its own (AFK-4974) and landed through the repo's queue.
      if (!exporting.has(reading)) {
        exporting.add(reading);
        void syncDocsStore(product, repo)
          .then((sync) => {
            if (sync.state === "landing") log.info("lander-sweep", `docs export ${product.slug}/${repo.name}: landing ${sync.landing.id}`);
          })
          .catch((e) => log.warn("lander-sweep", `docs export ${product.slug}/${repo.name} failed`, e))
          .finally(() => exporting.delete(reading));
      }
      try {
        await prepareBare(bare, repo.localPath);
        const text = await git(["show", `HEAD:${CHECKS_PATH}`], bare).catch(() => null);
        if (!text) continue;
        for (const check of scheduledChecks(parseChecks(text))) {
          const last = await lastCheckRun(product.id, repo.name, check.name, "schedule");
          await checkScheduledRun(product, repo, last).catch((e) => log.warn("lander-sweep", `scheduled check ${check.name} on ${product.slug}/${repo.name} couldn't be read for a failure`, e));
          if (last && now - Date.parse(last.startedAt) < check.everyMs!) continue;
          queueScheduledCheck(product, repo, check.name);
        }
      } catch (e) {
        log.warn("lander-sweep", `lander schedule for ${product.slug}/${repo.name} failed`, e);
      }
    }
  }
}

/**
 * Landings in flight (AFK-1066, AFK-2013), taken over at boot before
 * anything lands: those a previous lifetime left run again, each from the
 * request it kept, and a Mac's leftover check containers go. On a hub too:
 * its checks run in cells (AFK-812). The policy is the lander's
 * (`takeOverLandings`); it is registered here.
 */
export const landingsInFlight: InFlightKind = {
  name: "lander's landings",
  on: "both",
  takeOver: async () => {
    const { resumed, interrupted } = await takeOverLandings();
    // What a previous lifetime left where checks run: containers on Colima, nothing on a hub (AFK-812).
    void placeFor(null).sweepLeftovers().catch(() => {});
    return { resumed, lost: interrupted };
  },
};

/** The sweep's clock: a minute after boot, then on its interval. */
export const landerClock: ClockSpec = {
  name: "lander sweep",
  everyMs: LANDER_SWEEP_MS,
  first: 60_000,
  tick: () => landerSweepTick(),
};
