import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { finishCheckRun } from "../store/bound/landings";
import { getProduct } from "../store/bound/products";
import type { CellCheckEnded, CellCheckInFlight, InterruptedCheck } from "../store/landings";
import type { Check } from "../checks";
import { log } from "../log";
import type { CheckOutcome } from "./shared";

/**
 * A landing's checks across the lander's takeover on a hub (AFK-4042). A
 * check runs as a pod in the cell that serves the product's client, and a
 * pod doesn't die with the server that asked for it, so a takeover leaves a
 * resumed landing's runs still running in a cell whose agent adopts, and
 * the rerun asks that cell to join each one (`runPodCheck`'s `adopt`). Every
 * other run the takeover ends `interrupted`, and its pod goes from the cell
 * (`check-stop`), asked again until the cell takes it, so it neither holds
 * the rerun's room nor runs on beside it. An agent older than the adopt
 * gets only that, the floor, since asked to check under a running pod's
 * name it would delete that pod, and after it would run the check again.
 */

/** A run a takeover left running for its landing's rerun to join. */
export interface Adoptable {
  id: string;
  name: string;
  startedAt: string;
  cellId: string;
  clientId: string;
  /** Which of its check's shards it ran as (AFK-4129), or null for a check run whole. */
  shard?: number | null;
}

/** A run that ended before afk restarted, left for its landing's rerun to ask its cell for (AFK-5485). */
export interface EndedRun extends Adoptable {
  state: CellCheckEnded["state"];
  /** The commit its pod checked, which its row names until the rerun keeps it. */
  sha: string;
  output: string | null;
}

/** A run's key among its landing's runs to join: its check's name, and its shard where it is one (AFK-4129). */
const adoptKey = (name: string, shard?: number | null) => (shard ? `${name}#${shard}` : name);

/** How often a stop its cell hasn't taken is asked again. */
const stopRetryMs = () => Number(process.env.AFK_CHECK_STOP_RETRY_MS) || 30_000;
/**
 * How long after its run started a pod's stop is still asked: past any
 * check pod's own deadline, twice its timeout and ten minutes, for the
 * longest check afk's files declare, so it is surely gone by then.
 */
const STOP_BOUND_MS = 3 * 3600_000;

interface AdoptState {
  /** Each resumed landing's runs to join, by check name and shard. */
  runs: Map<string, Map<string, Adoptable>>;
  /** Each resumed landing's runs that had ended, for its rerun to ask its cell for once (AFK-5485), by check name and shard. */
  ended?: Map<string, Map<string, EndedRun>>;
  /** The answers its rerun asked for, each held for its check's lane: the run kept, or null where it runs again. */
  kept?: Map<string, Map<string, Promise<CheckOutcome | null>>>;
}
const g = globalThis as unknown as { __afkAdoptable?: AdoptState };
const state: AdoptState = (g.__afkAdoptable ??= { runs: new Map() });
const ended = (state.ended ??= new Map());
const kept = (state.kept ??= new Map());

/** The coordinator, imported once however many stops ask for it at once. */
let coordinatorImport: Promise<typeof import("../cells/coordinator")> | null = null;
const coordinator = () => (coordinatorImport ??= import("../cells/coordinator"));

/** Its check pod's names, as `checkArgs` and a retry name them. */
export function podNames(runId: string): string[] {
  const name = `afk-check-${runId.slice(0, 8).toLowerCase()}`;
  return [name, `${name}-retry`];
}

/** The cell that runs a product's checks, and whether its agent adopts; null where it has none. */
async function cellOf(productId: string): Promise<{ cellId: string; clientId: string; adopts: boolean } | null> {
  const product = await getProduct(productId);
  const client = product?.clientId ? await getClient(product.clientId) : null;
  if (!client?.cellId) return null;
  const cell = await getCell(client.cellId);
  return { cellId: client.cellId, clientId: client.id, adopts: cell?.adoptsChecks === true };
}

/**
 * Of the runs still running in a cell for landings the takeover resumes,
 * those whose cell's agent adopts: the takeover leaves these running, and
 * each landing's rerun joins its own.
 */
export async function adoptableOf<R extends CellCheckInFlight>(inFlight: readonly R[]): Promise<(Adoptable & Omit<R, "productId">)[]> {
  const cells = new Map<string, Awaited<ReturnType<typeof cellOf>>>();
  const out: (Adoptable & Omit<R, "productId">)[] = [];
  for (const { productId, ...run } of inFlight) {
    if (!cells.has(productId)) cells.set(productId, await cellOf(productId).catch(() => null));
    const cell = cells.get(productId);
    if (!cell?.adopts) continue;
    out.push({ ...run, cellId: cell.cellId, clientId: cell.clientId, shard: run.shard ?? null });
  }
  return out;
}

/** Leave these runs for their landings' reruns to join. */
export function leaveToAdopt(runs: readonly (Adoptable & { landingId: string })[]): void {
  for (const { landingId, ...run } of runs) {
    const of = state.runs.get(landingId) ?? new Map<string, Adoptable>();
    of.set(adoptKey(run.name, run.shard), run);
    state.runs.set(landingId, of);
  }
}

/** The run of `name`, and of its `shard` where it is one, that its landing's rerun joins, once: null where there is none to join. */
export function takeAdoptable(landingId: string | null, name: string, shard?: number | null): Adoptable | null {
  if (!landingId) return null;
  const of = state.runs.get(landingId);
  const key = adoptKey(name, shard);
  const run = of?.get(key) ?? null;
  if (run) of!.delete(key);
  return run;
}

/**
 * Leave these runs, which ended before afk restarted, for their landings'
 * reruns to ask their cells for (AFK-5485). Nothing of them runs in a cell,
 * so a rerun that never asks leaves each row as it ended.
 */
export function leaveEnded(runs: readonly (EndedRun & { landingId: string })[]): void {
  for (const { landingId, ...run } of runs) {
    const of = ended.get(landingId) ?? new Map<string, EndedRun>();
    of.set(adoptKey(run.name, run.shard), run);
    ended.set(landingId, of);
  }
}

/** Every run its last life left ended for a landing's rerun to ask for, once: null where none is left. */
export function takeEnded(landingId: string | null): { of: (name: string, shard?: number | null) => EndedRun | null } | null {
  const of = landingId ? ended.get(landingId) : undefined;
  if (!of) return null;
  ended.delete(landingId!);
  return { of: (name, shard) => of.get(adoptKey(name, shard)) ?? null };
}

/** Hold the answer a rerun asked for a check's run that had ended, for its lane to take. */
export function holdKept(landingId: string, name: string, shard: number | null | undefined, answer: Promise<CheckOutcome | null>): void {
  const of = kept.get(landingId) ?? new Map<string, Promise<CheckOutcome | null>>();
  of.set(adoptKey(name, shard), answer);
  kept.set(landingId, of);
}

/** The answer held for a check's run that had ended, once: null where none was asked. */
export function takeKept(landingId: string | null, name: string, shard?: number | null): Promise<CheckOutcome | null> | null {
  const of = landingId ? kept.get(landingId) : undefined;
  const key = adoptKey(name, shard);
  const answer = of?.get(key) ?? null;
  if (answer) of!.delete(key);
  return answer;
}

/** Forget the answers held for a landing's lanes once its attempt has run its checks, any it never took with them. */
export function forgetKept(landingId: string): void {
  kept.delete(landingId);
}

/**
 * Which of a landing's checks may keep a run that ended before afk
 * restarted (AFK-5485), on a rerun whose candidate has the tree that run
 * checked. None where the change touches the checks file, which is read at
 * the base. Of the rest, only a check whose inputs are all the candidate's
 * tree and whose end its cell's kept answer carries whole: not one of a
 * shared pod, which a takeover never joins; nor one that keeps paths for
 * the checks that need it, which went under its old run's group; nor a Mac
 * check, which no cell keeps; nor one that mounts another repo or builds
 * an image from one, read at that repo's ref; nor one that builds an image
 * from a context the change touches, built from the base.
 */
export function keptAcross<C extends Pick<Check, "pod" | "keep" | "where" | "repos" | "build" | "services">>(checks: readonly C[], changed: readonly string[], checksPath: string): C[] {
  if (changed.includes(checksPath)) return [];
  const touches = (b: NonNullable<Check["build"]>) => {
    const dir = b.context.replace(/^\.\/?/, "").replace(/\/$/, "");
    // Its Dockerfile is named from the repo's root, wherever its context is.
    const dockerfile = b.dockerfile.replace(/^\.\//, "");
    return changed.some((p) => !dir || p === dir || p.startsWith(`${dir}/`) || p === dockerfile);
  };
  const builds = (c: C) => [c.build, ...c.services.map((s) => s.build)].filter((b): b is NonNullable<Check["build"]> => !!b);
  return checks.filter((c) => !c.pod && c.keep.length === 0 && c.where !== "mac" && c.repos.length === 0 && builds(c).every((b) => b.repo === null && !touches(b)));
}

/**
 * A landing has ended (AFK-4042): any run of its last life its rerun never
 * reached, since it ended first or another check's failure stopped the
 * rest, goes from its cell, and its row ends `interrupted`. What it left
 * ended is forgotten, its rows as they are (AFK-5485).
 */
export async function settleAdoptable(landingId: string): Promise<void> {
  ended.delete(landingId);
  kept.delete(landingId);
  const of = state.runs.get(landingId);
  if (!of) return;
  state.runs.delete(landingId);
  for (const run of of.values()) {
    stopPods(run.cellId, run.clientId, run.id, run.startedAt);
    await finishCheckRun(run.id, "interrupted", "[afk] afk restarted while this check ran, and its landing's rerun never reached it, so its pod was stopped").catch((e) =>
      log.warn("lander", `${run.id}: its row was not ended: ${(e as Error).message}`),
    );
  }
}

/**
 * The pods of runs the takeover interrupted (AFK-4042): a landing's checks,
 * a Mac check's held services and a scan alike, each asked to go from the
 * cell that serves its product's client. Off the boot's path: nothing
 * waits on it.
 */
export function stopInterrupted(checks: readonly InterruptedCheck[]): void {
  const byProduct = new Map<string, InterruptedCheck[]>();
  for (const c of checks) byProduct.set(c.productId, [...(byProduct.get(c.productId) ?? []), c]);
  void Promise.all(
    [...byProduct].map(async ([productId, runs]) => {
      const cell = await cellOf(productId);
      if (cell) for (const c of runs) stopPods(cell.cellId, cell.clientId, c.id, c.startedAt);
    }),
  ).catch((e) => log.warn("lander", `the interrupted checks' pods were not stopped: ${(e as Error).message}`));
}

/**
 * Ask a run's cell to remove its pod and its `-retry`, again every
 * `stopRetryMs` until the cell takes each, since its agent may reach a new
 * server late, or until the pod has surely passed its own deadline. An
 * agent removes only a pod it is watching (`check-stop`), so a stop of one
 * that ended, or never was, changes nothing.
 */
export function stopPods(cellId: string, clientId: string, runId: string, startedAt: string): void {
  const until = (Date.parse(startedAt) || Date.now()) + STOP_BOUND_MS;
  void (async () => {
    const { askCell } = await coordinator();
    await Promise.all(
      podNames(runId).map(async (name) => {
        for (;;) {
          try {
            const { removed } = await askCell(cellId, { action: "check-stop", args: { clientId, name } }, 60_000);
            if (removed) log.info("lander", `stopped check pod ${name}, which afk's restart left running`);
            return;
          } catch (e) {
            if (Date.now() + stopRetryMs() >= until) {
              log.warn("lander", `${name} was not stopped, so it runs out its deadline: ${(e as Error).message}`);
              return;
            }
            await new Promise((r) => setTimeout(r, stopRetryMs()).unref?.());
          }
        }
      }),
    );
  })().catch(() => {});
}

/** For a test: forget every run left to adopt. */
export function forgetAdoptable(): void {
  state.runs.clear();
  ended.clear();
  kept.clear();
}
