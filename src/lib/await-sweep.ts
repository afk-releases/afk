import { BY_PLATFORM } from "./domain/todos";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getProduct, liftTodoAwait, listAwaiting, markAwaitImpossible } from "./store/bound/products";
import type { Todo, TodoAwait } from "./domain/todos";
import { CONDITIONS, liftedLine, type ConditionOf, type ConditionWorld } from "./awaits";
import { runFixedCheck } from "./ask-check-sweep";
import { carriesCommit } from "./place-carries";
import { afkBare, installJudge } from "./install-commit";
import { installedVersion } from "./installs";
import { tick as readyTick } from "./ready-sweep";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { threadHeld } from "./thread-held";

const exec = promisify(execFile);

/**
 * The await sweep (AFK-1180): the clock that lifts a todo's wait when what
 * it waits on has happened, so nobody has to say so and no Do starts only to
 * park.
 *
 * Built as the surface sweep and the ask-check sweep are: a timer that
 * applies one rule and writes, and holds nothing, since the row is the
 * state. Each kind is met by its record's rule in `CONDITIONS` (AFK-2556),
 * as the park sweep meets a parked Do's, with no agent: an install
 * carrying a commit, a check, a delivery (AFK-1650), an occurrence afk
 * records after the wait was written (AFK-11122). A stored wait on
 * Colima's restart lifts at once, since Colima is gone (AFK-2282). A
 * delivery that finishes ticks this sweep, so it is lifted then rather than
 * within five minutes.
 *
 * A written condition is never lifted here: the Delivery lead re-reads it,
 * and a person or the filer lifts it with `update_todo`. A lift writes the
 * line saying what lifted it, and the ready sweep is ticked, so a Ready todo
 * that was waiting starts at once in its row's order. An install wait still
 * unmet whose commit is off afk's main is marked as one nothing will lift
 * (AFK-11130), and so is an occurrence wait whose target, repo, alert
 * source or route is gone (AFK-11802); each stays for its filer to fix.
 */
export const AWAIT_SWEEP_MS = 5 * 60 * 1000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface AwaitWorld extends ConditionWorld {
  /** A wait lifted: have the ready sweep look now. */
  lifted: () => void | Promise<void>;
  /** Why an occurrence wait still unmet can never lift (AFK-11802): what it names is gone. Unread where absent. */
  occurrenceGone?: (todo: Todo, wait: ConditionOf<"occurrence">) => Promise<string | null>;
}

/**
 * The parts of a process's first tick, each by its wall time and the thread
 * held inside it (AFK-13609): the first tick after a hub's takeover held
 * the new leader's thread 6.6 s, its thread off the CPU, and nothing said
 * which part. The first tick alone, said in one line once it ends, since
 * later ticks find the modules loaded and the files read. On `globalThis`,
 * so a second bundle's copy never times a second first tick.
 */
const firstTick = globalThis as unknown as { __afkAwaitFirstTick?: string[] | "done" };

/** `work`, timed as one of the first tick's parts while the first tick runs. */
export async function timedPart<T>(part: string, work: () => Promise<T>): Promise<T> {
  const parts = firstTick.__afkAwaitFirstTick;
  if (!Array.isArray(parts)) return await work();
  const t0 = Date.now();
  const h0 = threadHeld(t0);
  try {
    return await work();
  } finally {
    const t1 = Date.now();
    const h1 = threadHeld(t1);
    parts.push(`${part} ${t1 - t0}ms${h0 !== null && h1 !== null ? ` (held ${Math.round(h1 - h0)}ms)` : ""}`);
  }
}

/** The commit this process runs: its release's or its build's version, or its working directory's HEAD on a dev server. */
export async function runningCommit(): Promise<string | null> {
  const installed = installedVersion();
  if (installed) return installed;
  try {
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), timeout: 10_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export const platformWorld: AwaitWorld = {
  runningCommit,
  carries: async (running, awaited) => carriesCommit(running, awaited, [...(await afkBare()), process.cwd()], { docs: true }),
  delivered: async (todo, wait) => {
    const product = await getProduct(todo.productId);
    if (!product) return null;
    const { readDeliveryWait } = await timedPart("delivery-wait's import", () => import("./delivery-wait"));
    const read = await readDeliveryWait(product, wait);
    return read.state === "met" ? read.delivery : null;
  },
  check: async (todo, wait) => {
    // A stored Key Vault wait is one nobody can run any more (AFK-4533): it waits for a person, and the Delivery lead asks after a week.
    if (wait.check.kind === "key_vault_secret") return { passed: false };
    const result = await runFixedCheck(todo, wait.check);
    return "error" in result ? { passed: false, error: result.error } : { passed: result.passed };
  },
  occurred: async (todo, wait) => await (await timedPart("occurrence-wait's import", () => import("./occurrence-wait"))).occurredFor(todo, wait),
  occurrenceGone: async (todo, wait) => await (await timedPart("occurrence-wait's import", () => import("./occurrence-wait"))).occurrenceGoneFor(todo, wait),
  lifted: async () => await readyTick(),
};

/** Each read once a tick, and only where some wait asks for it. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | null = null;
  return () => (value ??= read());
}

/**
 * One tick: read each waiting todo's condition by its record's rule, and
 * lift those that are met. Returns the refs it lifted — only those the lift
 * landed on: a wait changed or lifted by hand while it was read is left as
 * it is. The commit is read once a tick, and only where some wait asks.
 */
export async function sweepAwaits(world: AwaitWorld = platformWorld, now: Date = new Date()): Promise<string[]> {
  const lifted: string[] = [];
  const tickWorld: ConditionWorld = { ...world, runningCommit: once(world.runningCommit) };
  const listed = await timedPart("the list", () => listAwaiting());
  for (const todo of listed) {
    const wait = todo.awaits;
    if (!wait) continue;
    const met = CONDITIONS[wait.kind].met as ((wait: TodoAwait, todo: Todo, world: ConditionWorld) => Promise<string | null>) | null;
    if (!met) continue;
    let found: string | null = null;
    try {
      found = await timedPart(`${todo.ref}'s ${wait.kind} wait`, () => met(wait, todo, tickWorld));
    } catch (e) {
      log.warn("await-sweep", `${todo.ref}'s ${wait.kind} wait could not be read (${e instanceof Error ? e.message : String(e)})`);
    }
    if (found === null) continue;
    if (await liftTodoAwait(BY_PLATFORM, todo.id, wait, liftedLine(wait, found, now))) lifted.push(todo.ref);
  }
  if (lifted.length > 0) await world.lifted();
  await markInstallsOffMain(listed);
  await markOccurrencesGone(listed, world);
  return lifted;
}

/**
 * Mark each listed occurrence wait not yet marked whose target, repo, alert
 * source or route of afk's is gone as one nothing will lift (AFK-11802), as
 * an install's off main is, so the stuck walk lists it at once rather than a
 * week on. A wait lifted this tick fails the mark's match on the wait
 * standing, and a read that fails leaves it as it is.
 */
async function markOccurrencesGone(listed: readonly Todo[], world: AwaitWorld): Promise<void> {
  const gone = world.occurrenceGone;
  if (!gone) return;
  for (const todo of listed) {
    const wait = todo.awaits;
    if (wait?.kind === "occurrence" && !wait.impossible) await markOccurrenceGone(todo, wait, gone);
  }
}

/** Mark one occurrence wait as one nothing will lift where what it names is gone; a read that fails leaves it as it is. */
async function markOccurrenceGone(todo: Todo, wait: ConditionOf<"occurrence">, gone: NonNullable<AwaitWorld["occurrenceGone"]>): Promise<void> {
  try {
    const why = await gone(todo, wait);
    if (why && (await markAwaitImpossible(BY_PLATFORM, todo.id, wait, why))) log.info("await-sweep", `${todo.ref}'s occurrence wait can't lift: ${why}`);
  } catch (e) {
    log.warn("await-sweep", `${todo.ref}'s occurrence wait could not be read for whether what it names is gone (${e instanceof Error ? e.message : String(e)})`);
  }
}

/**
 * Mark each listed install wait not yet marked whose commit is off afk's
 * main as one nothing will lift (AFK-11130), so the Delivery lead's stuck
 * walk, which reads no git, lists it at once. Main is read once, after the
 * waits were listed; a commit git can't judge for sure is left as it is,
 * and a wait lifted this tick fails the mark's match on the wait standing.
 */
async function markInstallsOffMain(listed: readonly Todo[]): Promise<void> {
  const unmarked = listed.flatMap((todo) => (todo.awaits?.kind === "install" && !todo.awaits.impossible ? [{ todo, wait: todo.awaits }] : []));
  if (unmarked.length === 0) return;
  const judge = installJudge();
  for (const { todo, wait } of unmarked) {
    try {
      const verdict = await judge.judge(wait.commit);
      if (verdict.state === "off" && (await markAwaitImpossible(BY_PLATFORM, todo.id, wait, verdict.why))) {
        log.info("await-sweep", `${todo.ref}'s install wait can't lift: ${verdict.why}`);
      }
    } catch (e) {
      log.warn("await-sweep", `${todo.ref}'s install wait could not be judged against afk's main (${e instanceof Error ? e.message : String(e)})`);
    }
  }
}

/**
 * One tick of the clock, its parts timed where it is the process's first:
 * the line it said of them, or null on any later tick.
 */
export async function awaitTick(sweep: () => Promise<string[]> = () => sweepAwaits()): Promise<string | null> {
  const first = firstTick.__afkAwaitFirstTick === undefined;
  if (first) firstTick.__afkAwaitFirstTick = [];
  const t0 = Date.now();
  let line: string | null = null;
  try {
    const refs = await sweep();
    if (refs.length > 0) log.info("await-sweep", `lifted ${refs.join(", ")}`);
  } finally {
    if (first) {
      const parts = firstTick.__afkAwaitFirstTick as string[];
      firstTick.__afkAwaitFirstTick = "done";
      line = `this process's first tick took ${Date.now() - t0}ms: ${parts.join(", ") || "no part timed"}`;
      log.info("await-sweep", line);
    }
  }
  return line;
}

/** The sweep's clock: started at boot, within seconds and then every five minutes. */
export const awaitClock: ClockSpec = {
  name: "await sweep",
  everyMs: AWAIT_SWEEP_MS,
  tick: async () => void (await awaitTick()),
};
