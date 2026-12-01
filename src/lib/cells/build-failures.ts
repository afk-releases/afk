import type { AlertReading } from "../store/alert-poll";
import type { ImageState } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import { makeRules, redactText } from "../redaction";

/**
 * A hub's builds that keep failing (AFK-2140): a product's toolchain in its
 * cell (`toolchains.ts`) and afk's release train (`release.ts`). The M5's
 * `afk/default` failed 263 times in twelve days, an hour apart, and told
 * nobody; both of these retried the same way.
 *
 * - **Back-off.** A key is what a build is of: a toolchain's inputs in its
 *   cell, or the train's commit. Each failure of the same key in a row
 *   doubles the wait before the next try, from an hour to a day at most,
 *   counted from the key's own rows, so nothing new is stored. A build the
 *   hub restarted under doesn't count, and is tried again at once. New
 *   inputs or a new commit are a new key, tried at once.
 * - **Telling.** A `build_failures` source on the hub's own product reads
 *   one alert group per product and cell, and one for the train, from the
 *   newest builds of each whatever their keys (AFK-6906): bad from the
 *   {@link BUILD_FAILURES_ALERT_AT}th failure in a row, good again once one
 *   builds. Counted per key, a train whose main moved faster than the
 *   back-off failed once at each commit and never read bad. The ops
 *   manager's alert poll wakes on it as on any group.
 */

/** How many of a failed build's last lines with text its warn line carries, and how long each may be. */
export const FAILURE_LINES = 5;
export const FAILURE_LINE_CHARS = 300;

/**
 * The reason a build failed, as one line for its warn (AFK-9983): the
 * error's first line, then the last {@link FAILURE_LINES} lines with text
 * of its output and the rest of the error, each cut at
 * {@link FAILURE_LINE_CHARS}, joined with ` | `. A cell's error is `the
 * build failed:` with the build pod's log below it, so its first line alone
 * says nothing of why. The logger redacts the line as it writes it.
 */
export function failureLine(message: string, output = ""): string {
  const [head = "", ...rest] = message.split("\n");
  const lines = [...output.split("\n"), ...rest].map((l) => l.trim()).filter(Boolean).slice(-FAILURE_LINES);
  const cut = lines.map((l) => (l.length > FAILURE_LINE_CHARS ? `${l.slice(0, FAILURE_LINE_CHARS - 1)}…` : l));
  return [head.trim(), ...cut].filter(Boolean).join(" | ");
}

/** The wait after one failure; each further failure in a row doubles it. */
export const BACKOFF_FIRST_MS = 60 * 60_000;
/** The longest a key waits between tries. */
export const BACKOFF_MAX_MS = 24 * 60 * 60_000;
/** The failures in a row at which a key's group reads bad. */
export const BUILD_FAILURES_ALERT_AT = 3;

/** One build of a key, as either record keeps it. */
export interface BuildAttempt {
  state: ImageState;
  endedAt: string | null;
  output: string | null;
}

/** How long a key waits after `failures` failures in a row: 1 h, 2 h, 4 h, 8 h, 16 h, then 24 h. */
export function retryWaitMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BACKOFF_FIRST_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

/**
 * A key's failures in a row, from its builds newest first: counted back to
 * the last that built, past any the hub restarted under or that is building.
 * `last` is the newest failure.
 */
export function failureStreak(attempts: BuildAttempt[]): { failures: number; last: BuildAttempt | null } {
  let failures = 0;
  let last: BuildAttempt | null = null;
  for (const a of attempts) {
    if (a.state === "built") break;
    if (a.state !== "failed") continue;
    failures++;
    last ??= a;
  }
  return { failures, last };
}

/**
 * When a key whose newest build failed may be tried again, from its builds
 * newest first; null where it may be now: it has none, or its newest the
 * hub restarted under. A key that built, or is building, isn't asked about.
 */
export function nextTryAt(attempts: BuildAttempt[]): Date | null {
  const newest = attempts.find((a) => a.state !== "building");
  if (!newest || newest.state !== "failed") return null;
  const { failures } = failureStreak(attempts);
  // A failure with no end recorded is treated as just ended.
  const ended = newest.endedAt ? Date.parse(newest.endedAt) : Date.now();
  return new Date(ended + retryWaitMs(failures));
}

/** Whether a key whose newest build failed is tried again now. */
export function mayRetry(attempts: BuildAttempt[], now = Date.now()): boolean {
  const at = nextTryAt(attempts);
  return !at || now >= at.getTime();
}

/** The `build_failures` source's label on its product. */
export const BUILD_FAILURES_SOURCE_LABEL = "Hub builds failing in a row";

/** The end of a build's output, as much as says why it failed, with anything afk's patterns take for a secret replaced. */
const OUTPUT_TAIL = 3000;
const RULES = makeRules([]);
const tail = (output: string | null) => redactText((output ?? "").slice(-OUTPUT_TAIL), RULES).text;

const RUNBOOK =
  "Read the output's end to judge whose fault it is. A toolchain that fails on its product's own devcontainer.json, its Compose files or a Dockerfile they build is that product's: file a todo on it naming the error. A fault in afk's builder image, a cell (its BuildKit, Zot or pool) or the release train is afk's: file it on afk. A passing fault (a registry timeout, a node that went away) needs nothing: the back-off tries again on its own, 1 h after the first failure, doubling to 24 h, and new inputs or a new commit build at once.";

/** The alert group's key for a product's toolchain in a cell. */
export const toolchainGroupKey = (productId: string, cellId: string) => `toolchain:${productId}:${cellId}`;
/** The alert group's key for a product's release train. */
export const releaseGroupKey = (productId: string) => `release:${productId}`;

/**
 * What one group reads, given its newest builds whatever their keys (`run`)
 * and the newest key's own (`attempts`), each newest first: the streak from
 * the first, when that key is tried again from the second. `at` follows the
 * label. Null where it has no builds.
 */
export function buildFailureReading(
  groupKey: string,
  what: string,
  builds: { run: BuildAttempt[]; attempts: BuildAttempt[]; at?: string },
  details: Record<string, unknown>,
): AlertReading | null {
  const { run, attempts } = builds;
  if (run.length === 0) return null;
  const { failures, last } = failureStreak(run);
  const bad = failures >= BUILD_FAILURES_ALERT_AT;
  const next = nextTryAt(attempts);
  const at = builds.at ? ` ${builds.at}` : "";
  return {
    groupKey,
    label: failures === 0 ? `${what} isn't failing${at}` : `${what} has failed ${failures} time${failures === 1 ? "" : "s"} in a row${at}`,
    bad,
    details: {
      ...details,
      failures,
      threshold: BUILD_FAILURES_ALERT_AT,
      ...(last ? { lastFailedAt: last.endedAt, output: tail(last.output) } : {}),
      ...(next ? { nextTryAt: next.toISOString() } : {}),
      runbook: RUNBOOK,
    },
  };
}

/** What the readings need of the hub's records. */
export interface BuildFailuresWorld {
  products: () => Promise<Product[]>;
  /** The cell serving a product's client, and its name. */
  cellOf: (product: Product) => Promise<{ id: string; name: string } | null>;
  /**
   * A product's toolchain in a cell: its newest builds whatever their inputs
   * (`run`), and the builds of the newest inputs (`attempts`), newest first,
   * with the commit those were of.
   */
  toolchainAttempts: (product: Product, repoName: string, cellId: string) => Promise<{ sha: string; run: BuildAttempt[]; attempts: BuildAttempt[] } | null>;
  /** The train's newest builds for a product whatever their commits (`run`), and the newest commit's own (`attempts`), newest first. */
  releaseAttempts: (product: Product) => Promise<{ sha: string; cellId: string; run: BuildAttempt[]; attempts: BuildAttempt[] } | null>;
  isAfkOwn: (product: Product, repoName: string) => boolean;
}

/** The alert poll's readings: one group per product's toolchain in its cell, and one per release train. */
export async function buildFailureReadings(world: BuildFailuresWorld): Promise<AlertReading[]> {
  const out: AlertReading[] = [];
  for (const product of await world.products()) {
    const repo = product.repos.find((r) => r.toolchain);
    if (repo) {
      const cell = await world.cellOf(product);
      const t = cell ? await world.toolchainAttempts(product, repo.name, cell.id) : null;
      const r = cell && t
        ? buildFailureReading(toolchainGroupKey(product.id, cell.id), `${product.name}'s toolchain in cell ${cell.name}`, t, {
            build: "toolchain",
            product: product.slug,
            repo: repo.name,
            cell: cell.name,
            commit: t.sha,
          })
        : null;
      if (r) out.push(r);
    }
    if (product.repos.some((r) => world.isAfkOwn(product, r.name))) {
      const t = await world.releaseAttempts(product);
      const r = t
        ? buildFailureReading(releaseGroupKey(product.id), `${product.name}'s release train`, { ...t, at: `(newest at ${t.sha.slice(0, 7)})` }, {
            build: "release",
            product: product.slug,
            cell: t.cellId,
            commit: t.sha,
          })
        : null;
      if (r) out.push(r);
    }
  }
  return out;
}

/** The `build_failures` source on the hub's own product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<boolean>>();
export function ensureBuildFailuresSource(slug = process.env.AFK_CELL_DISK_PRODUCT ?? "afk"): Promise<boolean> {
  let p = made.get(slug);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("../store/bound/alert-poll");
const { listProducts } = await import("../store/bound/products");
      const product = (await listProducts("active")).find((x) => x.slug === slug);
      if (!product) return false;
      await upsertAlertSource({ productId: product.id, kind: "build_failures", label: BUILD_FAILURES_SOURCE_LABEL });
      return true;
    })();
    // Not made, or failed: tried again at the next hello.
    p.then((ok) => void (ok || made.delete(slug)), () => void made.delete(slug));
    made.set(slug, p);
  }
  return p;
}
