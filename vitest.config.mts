import { readFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { configDefaults, defineConfig } from "vitest/config";
import { GUARDRAIL_GUARDS } from "./src/lib/guardrails/vitest.config.mts";
import { BalancedSequencer } from "./src/test-shards.mts";

// `AFK_TEST_STORE=postgres` runs the suite on a real Postgres at
// `AFK_TEST_PG_URL`, a schema per store (`search_path=<prefix>*`, driver.ts),
// which is the only run that exercises postgres.js itself. Not a gate, and
// worth running on the store and tool tests: session-manager-*.test.ts wait
// on writes by draining microtasks, which cannot wait on a network.
const onPostgres = process.env.AFK_TEST_STORE === "postgres";

// On a real Postgres the compaction test (AFK-8755) seeds 960,000 events and
// rebuilds a month's indexes for about 6 minutes, and the session_events
// tests run beside it timed out (AFK-9021). There it is the `compaction`
// project, whose groupOrder runs it after every other project, alone. On
// PGlite it skips, and stays in `app`.
const COMPACTION_TESTS = onPostgres ? ["src/lib/store/event-compaction.postgres.test.ts"] : [];

// The Mac agent's tests (AFK-2436): its own, and the two outside it that
// read it, the hub's forwards against its Agent and setup-mac.sh's pins
// against its own. They are the `mac` project, which the `mac-suite` check
// runs, and the rest are `app`, which `suite` runs, so that each check's
// reads fall within the paths `.afk/checks.yaml` declares for it. A bare
// `vitest run` still runs both.
const MAC_TESTS = ["mac-agent/**/*.test.ts", "src/lib/mac-service/forwards.test.ts", "src/lib/mac-service/mac-refusal-words.test.ts", "scripts/setup-mac.test.ts", "src/lib/check-place/mac-record.test.ts", "src/lib/journey-kit-agent.test.ts"];

// The app's quick tree-wide guards (Verification standard 1.1): the `guards`
// project, which the `guards` check runs on every landing, apart from `suite`
// so a landing that trips one fails within about a minute and the lander
// stops its other checks (AFK-2483). `app` leaves them out, so each runs once
// a landing. route-budgets.test.ts seeds boards for over a minute, so it
// stays in `app`; mac-agent/imports.test.ts is the Mac agent's, in `mac`.
// The guardrail guards aren't here: they run from a config of their own on a
// listed path, src/lib/guardrails/vitest.config.mts, which the `guardrails`
// check runs whole (AFK-9262), and `app` leaves out its GUARDRAIL_GUARDS.
const GUARD_TESTS = [
  "src/lib/client-imports.test.ts",
  "src/lib/history/grants.test.ts",
  "src/lib/store/connection.test.ts",
  "src/lib/agent-prose.test.ts",
  "src/lib/seed-tier.test.ts",
  "src/components/a11y-coverage.test.ts",
  "src/components/write-imports.test.ts",
  // No Button drops its 44pt floor below lg with a bare h-auto (AFK-10104).
  "src/components/button-floor.test.ts",
  // No page draws a native <select>, whose value a browser cuts at its box (AFK-10157).
  "src/components/native-select.test.ts",
  // Every write a page sends has an action budget (AFK-3676): it reads the whole browser bundle.
  "src/lib/action-budgets/page-writes.test.ts",
  // No new import cycle at load, lazy import dodging one, or store in a run-time cycle (AFK-5213),
  // and no new import up afk's layers, at run time or for a type (AFK-6045): both read each module
  // once, in this one file (AFK-8670). No new module the suite's setup loads (AFK-14389), on the
  // selection's own reading of the tree, a second walk.
  "src/lib/import-structure.test.ts",
  // The layer check on fixture graphs.
  "src/lib/import-layers.test.ts",
  // Eight guards that read every file's syntax, in one walk that parses each file once
  // between them (AFK-12880): computed-loads, console-calls, dates-locale, screen-its,
  // async-surface, thread-hold, guard-files (AFK-12968) and esbuild-calls (AFK-14875),
  // each in its own .guard.ts.
  "src/lib/tree-guards.test.ts",
  // No server code names a repo's main but its decider, main-ref.ts (AFK-2617).
  "src/lib/main-ref-sites.test.ts",
  // No server module keeps state once per bundle unlisted, or a globalThis key no test loads twice (AFK-3100).
  "src/lib/module-state.test.ts",
  "src/lib/runner-imports.test.ts",
  // Each fails on a change to files it doesn't name, so they're guards too
  // (AFK-3570).
  "src/lib/statement-budget.test.ts",
  "src/lib/statement-budget-products.test.ts",
  "src/lib/date-fns-imports.test.ts",
  "src/lib/store/contractions.test.ts",
  "src/lib/board-headers.test.ts",
  // A by-list dockerignore admits every file its image copies (AFK-4057).
  "src/lib/image-context.test.ts",
  // No e2e spec leaves a fetching route handler on after its test (AFK-4988).
  "src/lib/e2e-unroute.test.ts",
  // Every e2e spec loads under Playwright, which the daily e2e run needs and no landing runs (AFK-10023).
  "src/lib/e2e-loads.test.ts",
  // package.json, the e2e check's image and the toolchain's browser pin one Playwright (AFK-5158).
  "src/lib/playwright-versions.test.ts",
  // Every test that skips without helm is in the `charts` project (AFK-6789).
  "src/lib/chart-tests.test.ts",
  // Every browser test is in the `browser` project, which a scheduled check runs (AFK-14407).
  "src/lib/browser-tests.test.ts",
  // Every file reaching mac-agent/ is the Mac agent's program's, never Next's build's (AFK-9785).
  "src/lib/mac-tsconfig.test.ts",
  // No script under pipefail pipes into a reader that stops before its input ends (AFK-4661).
  "src/lib/pipefail-readers.test.ts",
  // Every relay passes an upstream break on, closed mid-body or reset past its headers (AFK-10629).
  "src/lib/relay-breaks.test.ts",
];

// The generated copies' guards (AFK-2564): the eval suite's byte check and
// the tool inputs' baseline, the `copies` project, which the `copies` check
// runs. On a landing that check regenerates both and hands them back to the
// lander to land, rather than refusing a stale copy; elsewhere it only checks.
// by-command.test.ts runs the fake afk-tool over the generated mocks, so it
// is one of them (AFK-8151).
const COPIES_TESTS = ["src/lib/eval-suite.test.ts", "src/lib/tools/schema-compat.test.ts", "src/lib/eval-suite/by-command.test.ts"];

// Every check's `hands_back:` globs, which no test outside `copies` may read
// (AFK-8151): src/test-setup.ts fails a file that does.
const HANDED_BACK: string[] = Object.values((parseYaml(readFileSync(new URL("./.afk/checks.yaml", import.meta.url), "utf8")) as { checks: Record<string, { hands_back?: string[] }> }).checks).flatMap((c) => c.hands_back ?? []);

// The PGlite pool the projects that open a store make once a run (AFK-787,
// AFK-2345), and none on a real Postgres. A global setup of each such
// project's own, never the root's (AFK-8351).
const PGLITE_SETUP = onPostgres ? [] : ["./src/test-global-pglite.ts"];

// The Inbox summary's wire (AFK-6495), a setup file of its own that only the
// projects whose run-time reads reach src/lib/inbox-summary.ts list
// (AFK-8351), since its import of the Inbox reaches most of src/lib: `app`,
// `guards` and `copies`, as scripts/check-reach.mts reads them on 24 Nov
// 2026. A project that comes to reach it without listing it throws on the
// summary's first unwired read.
const INBOX_SETUP = ["./src/test-setup-inbox.ts"];

// The cell agent's writes against a real kube-apiserver (AFK-7448): the
// `kube` project, which the `kube` check runs once scripts/kube-api.sh has
// fetched the server, and which no other project runs.
export const KUBE_TESTS = ["cell-agent/**/*.kube.test.ts", "examples/vm/**/*.kube.test.ts"];

// The chart tests (AFK-6789): each renders a chart of afk's with `helm
// template`, or runs a script that does, and skips where helm is missing, as
// it is from the suite's image. They are the `charts` project, which the
// `charts` check runs with the helm scripts/helm-bin.sh fetches onto its
// PATH, and which `app` leaves out, so none skips at landing. chart-tests.test.ts, a guard, fails
// a test file that skips without helm and isn't listed here, and
// chart-tools.test.ts fails the check where helm or openssl is missing.
export const CHART_TESTS = [
  "src/lib/delivery/chart-tools.test.ts",
  "src/lib/delivery/helm-template.test.ts",
  "src/lib/stream-door-chart.test.ts",
  "cell-agent/agent-image.test.ts",
  "examples/vm/values.test.ts",
  "cell-agent/buildkit-pool.test.ts",
  "cell-agent/chart-sizes.test.ts",
  "cell-agent/checks-pool.test.ts",
  "cell-agent/click-op-run-chart.test.ts",
  "cell-agent/dns.test.ts",
  "cell-agent/environment-dns.test.ts",
  "cell-agent/evals.test.ts",
  "cell-agent/fenced.test.ts",
  "cell-agent/gateway-memory.test.ts",
  "cell-agent/keeps.test.ts",
  "cell-agent/node-fence.test.ts",
  "cell-agent/placement.test.ts",
  "cell-agent/priority.test.ts",
  "cell-agent/pull-policy.test.ts",
  "cell-agent/release-verify.test.ts",
  "cell-agent/sessions-kube.test.ts",
  "cell-agent/shared-pool.test.ts",
  "cell-agent/system-reads-chart.test.ts",
  "cell-agent/upstream-chart.test.ts",
  "cell-agent/zot-chart.test.ts",
  "cell-agent/zot-readers.test.ts",
  "deploy/cell/package.test.ts",
  "deploy/copy/environments.test.ts",
  "images/pinned-fetches.test.ts",
  "src/lib/delivery/deliverer-minter.test.ts",
  "src/lib/delivery/fence-rollback.test.ts",
  "src/lib/delivery/hub-aws-seed.test.ts",
  "src/lib/delivery/hub-aws.test.ts",
  "src/lib/delivery/hub-azure-reader-chart.test.ts",
  "src/lib/delivery/hub-backups-chart.test.ts",
  "src/lib/delivery/hub-cell-wildcards-chart.test.ts",
  "src/lib/delivery/hub-image-mirror-chart.test.ts",
  "src/lib/delivery/hub-chart-sizes.test.ts",
  "src/lib/delivery/hub-door-body-caps.test.ts",
  "src/lib/delivery/hub-door-changes-download.test.ts",
  "src/lib/delivery/hub-door-driver-chart.test.ts",
  "src/lib/delivery/hub-door-gcm-chart.test.ts",
  "src/lib/delivery/hub-door-git.test.ts",
  "src/lib/delivery/hub-door-listeners.test.ts",
  "src/lib/delivery/hub-door-log-chart.test.ts",
  "src/lib/delivery/hub-door-oidc-chart.test.ts",
  "src/lib/delivery/hub-export-chart.test.ts",
  "src/lib/delivery/hub-history-chart.test.ts",
  "src/lib/delivery/hub-home-dirs-chart.test.ts",
  "src/lib/delivery/hub-home-snapshots-chart.test.ts",
  "src/lib/delivery/hub-local-shells-chart.test.ts",
  "src/lib/delivery/hub-logs-chart.test.ts",
  "src/lib/delivery/hub-node-disk-chart.test.ts",
  "src/lib/delivery/hub-pg-chart.test.ts",
  "src/lib/delivery/hub-pg-connections-chart.test.ts",
  "src/lib/delivery/hub-pg-disk-chart.test.ts",
  "src/lib/delivery/hub-prepull-chart.test.ts",
  "src/lib/delivery/hub-priority-chart.test.ts",
  "src/lib/delivery/hub-proxy-chart.test.ts",
  "src/lib/delivery/hub-shells-chart.test.ts",
  "src/lib/delivery/hub-stand-ins-chart.test.ts",
  "src/lib/delivery/hub-zot-chart.test.ts",
  "src/lib/delivery/local-dex-chart.test.ts",
  "src/lib/delivery/one-node-charts.test.ts",
  "src/lib/environments/copy-driver-chart.test.ts",
  "src/lib/environments/home-keys-chart.test.ts",
  "src/lib/environments/copy-toolchain-chart.test.ts",
  "src/lib/environments/copy-classes-chart.test.ts",
  "src/lib/environments/integration-quota.test.ts",
  "src/lib/environments/throwaway-room.test.ts",
  "src/lib/environments/progress-deadline-chart.test.ts",
];

// The browser tests (AFK-14407): each drives a real browser, and skips where
// none is, as in the suite's image. They are the `browser` project, which the
// scheduled `browser` check runs once a day in the `e2e` check's Playwright
// image, and which `app` leaves out, so they skip at no landing and the read
// map's guard (src/test-setup.ts), which holds `app` alone, never fails them
// for reads recorded where they skipped. The name is the rule: a test that
// needs a browser ends `.browser.test.ts`, and one that doesn't never does.
export const BROWSER_TESTS = ["**/*.browser.test.ts"];

// How many workers a run starts where its command names none, as a Do's
// `pnpm test` does (AFK-8989). A count the command names is the caller's to
// size, and is the run's whatever this reads (`runWorkers`, AFK-11239): every
// check in .afk/checks.yaml passes its own --maxWorkers, sized from its pod's
// `memory:`. What it protects is the
// pod's memory, which the session's runner shares, so the run takes what
// `memory.max` leaves past the session, at WORKER_BYTES a worker:
// - WORKER_BYTES: the suite's 8.50 GiB anonymous peak at nine workers, its
//   main process included, over the 7 days to 00:50 UTC on 18 Nov 2026
//   (AFK-7968, the `suite` check's `[afk] memory:` lines), a ninth of it.
// - SESSION_BYTES: about 1 GiB a session's runner and CLI hold beside its
//   work, as a cold tsc read it in a 4.5 GiB Do pod on 19 Nov 2026 (the
//   document "Cloning and running a checkout of your own").
// It is no more than vitest's own CPU default nor the CPUs `cpu.max` gives,
// and at least one. Where `memory.max` reads `max` or can't be read, as on a
// Mac, the machine's own memory stands in for it.
const WORKER_BYTES = (8.5 * 2 ** 30) / 9;
const SESSION_BYTES = 2 ** 30;

/** A cgroup file's text, or null where it can't be read. */
function cgroupFile(name: string): string | null {
  try {
    return readFileSync(`/sys/fs/cgroup/${name}`, "utf8").trim();
  } catch {
    return null;
  }
}

/** The workers a run may start in a container whose `memory.max` and `cpu.max` read as given. */
export function workersFor(memoryMax: string | null, cpuMax: string | null, cpus = availableParallelism(), machineBytes = totalmem()): number {
  const limit = memoryMax && /^\d+$/.test(memoryMax) ? Number(memoryMax) : machineBytes;
  const byMemory = Math.floor((limit - SESSION_BYTES) / WORKER_BYTES);
  const [quota, period] = (cpuMax ?? "max").split(/\s+/);
  const byQuota = /^\d+$/.test(quota) && Number(period) > 0 ? Math.ceil(Number(quota) / Number(period)) : Infinity;
  return Math.max(1, Math.min(byMemory, cpus - 1, byQuota));
}

/**
 * The count a command's own `--maxWorkers` or `--max-workers` names, with `=`
 * or as the next word, or null where it names none. It is handed on as
 * written, since vitest reads a count and a percentage of the CPUs alike, and
 * nothing after a bare `--` is vitest's.
 */
export function namedWorkers(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") return null;
    const m = /^--(?:maxWorkers|max-workers)(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    return m[1] ?? argv[i + 1] ?? null;
  }
  return null;
}

/**
 * The workers this run starts: the command's own `--maxWorkers`, else
 * `fallback`, which this config gives as `workersFor`. Each project takes the
 * root's `maxWorkers` through `extends: true`, and a root count set here beat
 * the command's flag there, so from AFK-8989 every check in pod `quick` ran
 * one worker where it asked for two (AFK-11239).
 */
export function runWorkers(argv: readonly string[], fallback: () => number): string | number {
  return namedWorkers(argv) ?? fallback();
}

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    // A build's standalone output carries a copy of the tree, tests and all,
    // and every afk server is a build now (scripts/serve.sh, AFK-1235).
    // e2e/ is Playwright's (AFK-1848), whose *.spec.ts vitest would collect.
    exclude: [...configDefaults.exclude, ".next/**", "e2e/**"],
    maxWorkers: runWorkers(process.argv, () => workersFor(cgroupFile("memory.max"), cgroupFile("cpu.max"))),
    // db.ts resolves its store at module load. Anything importing it under
    // test gets a fresh migrated store on PGlite instead (vitest isolates
    // modules per file), so no test can ever write a session row into the
    // database the platform is running on. Deliberately global rather than
    // per-file: the protection has to cover the next test file too, not just
    // the ones that remembered.
    env: {
      HARNESS_DB: onPostgres ? process.env.AFK_TEST_PG_URL! : "pglite:",
      // Nor does a test wait on a real build: a script that sources
      // scripts/build-lock.sh waits for the host's build lock (AFK-3372),
      // which a Do's build may hold for minutes. Tests of the lock name their own.
      AFK_BUILD_LOCK: "/nonexistent/afk-suite-build.lock",
      // Nor does a test ask Tailscale who owns the machine: with no owner and
      // no AFK_USER, `configuredUser` warns once a minute in each file's
      // process, and that one line filled most of a shard's kept output
      // (AFK-4938). A test of the no-owner path deletes it for itself.
      AFK_USER: "suite@example.com",
      AFK_HANDED_BACK_GLOBS: JSON.stringify(HANDED_BACK),
    },
    // `pnpm test:moved-clock <files>` sets AFK_CLOCK_SHIFT_MS, and only then
    // does every file run with the clock moved ahead (AFK-8074).
    setupFiles: ["./src/test-setup.ts", ...(process.env.AFK_CLOCK_SHIFT_MS ? ["./src/test-moved-clock.ts"] : [])],
    // On PGlite (AFK-787): initdb runs once per suite rather than once per
    // file, and V8 compiles PGlite's WebAssembly with Liftoff only. Tiering
    // its hot functions up to TurboFan, which a store's first migrations
    // set off, took a worker from about 780 MB to 1.65 GB for a moment, in
    // every file that opened a store. Liftoff alone held it near 750 MB,
    // and the suite ran no slower in the lander's container.
    // `--no-wasm-code-gc` (AFK-2614): Node 24's V8 can free a wasm import
    // wrapper twice when its wasm code GC runs, and aborts the process with
    // `Check failed: jit_page_->allocations_.erase(addr) == 1` in
    // `UnregisterWasmAllocation` (nodejs/node#66366, V8's 9b8ca54d5a, not yet
    // in 24.x). It failed 3 of about 670 `guards` and `copies` runs in the
    // week to 28 Oct. Without code GC, wasm code lives until its process
    // ends, which for a test worker or a script is a few minutes at most.
    // Every node a check starts with PGlite in it takes the flag: these
    // workers, the pool's children, the seed's and `scripts/eval.ts`'s
    // gen-eval-suite. Node rejects it in NODE_OPTIONS, so it goes on each
    // command line. Take it off them all once the node in .afk/checks.yaml's
    // image carries V8's fix.
    // A TMPDIR of the run's own comes first, so everything after it, each
    // project's PGlite pool included, makes its files there, and goes with
    // the run (src/test-global-tmp.ts, AFK-9069).
    // PGlite's pool is each project's own that opens a store, never the
    // root's (AFK-8351): `extends: true` concatenates a project's
    // globalSetup onto the root's, so `kube` could never take it off, and
    // made a pool twice that none of its tests opened.
    globalSetup: ["./src/test-global-tmp.ts"],
    execArgv: onPostgres ? [] : ["--liftoff-only", "--no-wasm-code-gc"],
    // A store on PGlite costs real CPU: a schema's DDL is ~45ms on a quiet
    // machine, and many tests open several stores. Under a full suite beside
    // busy peers (a load average in the thirties, 10 Oct) that pushed sound
    // tests past five seconds, and in the lander's container, where the
    // suite shares a 10-CPU VM with k3s and other products' checks (AFK-770).
    testTimeout: 15_000,
    hookTimeout: 30_000,
    // A test that fails runs once more, a timeout (AFK-770) or an assertion
    // alike, and one that fails again still fails the run. A test that passed
    // only on its retry is flaky: the suite's json report shows it, and the
    // lander gives it a sighting on its fix todo (AFK-3086), so a flake is
    // counted rather than sinking a landing that never touched it.
    retry: 1,
    // `--shard=k/N` takes the k-th of N bins balanced by each file's
    // committed time (src/test-shards.mts, AFK-3622), where vitest's own
    // split slices by count over a hash of each path. `suite` in
    // .afk/checks.yaml runs the app project unsharded, and takes the split
    // again by declaring `shards:`. Every run, sharded or not, runs its files
    // longest first by the same times (AFK-6313), where vitest's own order
    // with no results cache, as in a check pod, is largest file first.
    sequence: { sequencer: BalancedSequencer },
    projects: [
      { extends: true, test: { name: "app", exclude: [...configDefaults.exclude, ".next/**", "e2e/**", ...MAC_TESTS, ...GUARD_TESTS, ...GUARDRAIL_GUARDS, ...COPIES_TESTS, ...KUBE_TESTS, ...CHART_TESTS, ...BROWSER_TESTS, ...COMPACTION_TESTS], globalSetup: PGLITE_SETUP, setupFiles: INBOX_SETUP } },
      { extends: true, test: { name: "mac", include: MAC_TESTS, globalSetup: PGLITE_SETUP } },
      { extends: true, test: { name: "guards", include: GUARD_TESTS, globalSetup: PGLITE_SETUP, setupFiles: INBOX_SETUP } },
      { extends: true, test: { name: "copies", include: COPIES_TESTS, env: { AFK_HANDED_BACK_GLOBS: "[]" }, globalSetup: PGLITE_SETUP, setupFiles: INBOX_SETUP } },
      { extends: true, test: { name: "charts", include: CHART_TESTS, globalSetup: PGLITE_SETUP } },
      { extends: true, test: { name: "browser", include: BROWSER_TESTS, globalSetup: PGLITE_SETUP } },
      ...(onPostgres ? [{ extends: true as const, test: { name: "compaction", include: COMPACTION_TESTS, sequence: { sequencer: BalancedSequencer, groupOrder: 1 } } }] : []),
      // A case retried would meet its own Sandbox on the one server, so none
      // is; and nothing in it opens a store, so it lists no PGlite pool, only
      // the root's TMPDIR, under which its own global setup prepares the etcd
      // every file's server starts from a copy of (AFK-13947).
      { extends: true, test: { name: "kube", include: KUBE_TESTS, retry: 0, globalSetup: ["./cell-agent/kube-api-prepare.fixture.ts"] } },
    ],
  },
});
