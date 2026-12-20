import { parse as parseYaml } from "yaml";
import { PARSED_YAML_BYTES } from "./child-output";
import { checkWhenOf, type CheckWhen } from "./landing-checks";
import { withoutHubOnlyEnv } from "./check-zot-read";
import type { CheckShard } from "./check-column";
import { parseCpu, parseMemory } from "./check-sizes";
export { parseCpu, parseMemory };
export { checkLabel, type CheckShard } from "./check-column";

/**
 * `.afk/checks.yaml`: the checks a repo declares for afk's lander (AFK-648,
 * part P16 of AFK-634's plan; ADR 0059). It takes over what a repo's GitHub
 * Actions did: the checks that gate a landing, and the ones that run on a
 * schedule against main.
 *
 * ```yaml
 * image: node:24-bookworm         # the image checks run in, unless one names its own
 * env: { TZ: UTC }                # given to every container, under each check's own
 * memory: 2g                      # each container's limit, unless one names its own; 3g when left out
 * cpu: 1                         # in a cell, each pod's CPU request and limit, unless one names its own
 * setup:                          # run once in the checkout, before the checks
 *   - pnpm install --frozen-lockfile --prefer-offline
 * shared:                         # a change to any of these runs every check (AFK-2435)
 *   - package.json
 *   - tsconfig.json
 * keep:                           # in a cell, what setup made, restored for later checks (AFK-4099)
 *   - node_modules
 * checks:
 *   types:
 *     run: npx tsc --noEmit
 *   docs:
 *     run: pnpm lint:docs
 *     paths: [docs/**, "*.md"]    # runs only where the landing touches one of these
 *     timeout: 10m                # 15m when left out
 *     memory: 1500m               # k, m or g (or Ki, Mi, Gi); swap is never added
 *   api:
 *     run: pnpm test:api
 *     env: { NODE_ENV: test }
 *     services:                   # containers beside the check, per run
 *       postgres:
 *         image: postgres:16
 *         env: { POSTGRES_PASSWORD: test }
 *         ports: [5432]
 *         health: pg_isready -U postgres
 *         memory: 512m
 *   ui:
 *     build:                      # the check's image, built from main's tree (AFK-910)
 *       dockerfile: tools/ci/ui.Dockerfile
 *     run: pnpm test:ui
 *     repos:                      # another repo of the product, read-only at /repos/<name>
 *       compose: main             # a branch or a commit, resolved when the check starts
 *     services:
 *       keycloak:
 *         build:                  # built from the candidate, or another repo at a ref
 *           context: .
 *           dockerfile: apps/keycloak-theme/Dockerfile
 *         command: [start-dev, --import-realm, --http-port=8081]
 *         files:                  # read-only, from the candidate: container path → repo path
 *           /opt/keycloak/data/import/subjects.json: tools/dev/keycloak/subjects.json
 *         aliases: [auth]         # more names it is reached by
 *         ports: [8081]
 *   unit:
 *     run: pnpm test:unit
 *     lane: heavy                 # checks of one lane run in turn, in the file's order
 *   e2e:
 *     run: pnpm test:e2e
 *     lane: heavy                 # so the lane holds one check's memory at a time
 *   build:
 *     run: pnpm build
 *     keep: [.next/standalone]    # in a cell, left for the checks that need it (AFK-4127)
 *     key: [src/**, next.config.ts] # every file it reads: while they hold, a landed run's is reused (AFK-4128)
 *   smoke:
 *     run: pnpm test:smoke
 *     needs: [build]              # starts once build has passed, with what it keeps in place
 *   screenshots:
 *     run: pnpm test:visual
 *     arch: arm64                 # in a cell, only on nodes of this CPU, arm64 or amd64 (AFK-6471)
 *   lint-shell:
 *     run: shellcheck scripts/*.sh
 *     setup: false                # in a cell, its pod runs no setup: it reads nothing setup makes (AFK-4130)
 *   suite:
 *     run: pnpm vitest run --shard=$AFK_SHARD/$AFK_SHARDS
 *     shards: 4                   # in a cell, four copies side by side (AFK-4129)
 *   lint:
 *     run: pnpm lint
 *     pod: quick                  # in a cell, one pod for every check naming it, in turn (AFK-5293)
 *   format:
 *     run: pnpm format:check
 *     pod: quick
 *   nightly:
 *     run: pnpm test:e2e
 *     on: schedule                # `land` (the default) gates landing
 *     every: 24h
 *   gate:
 *     run: node eval/run.mjs
 *     readings: eval/readings.json # figures it writes, kept against each run (AFK-10240)
 *   ios:
 *     where: mac                  # `image` (the default), or the Mac service
 *     mac: { kind: test, scheme: App, project: ios/App.xcodeproj }
 *     env: { DATABASE_URL: "postgres://postgres:test@127.0.0.1:${POSTGRES_PORT}/postgres" }
 *     services:                   # on afk's side, forwarded onto the Mac's loopback
 *       postgres: { image: postgres:16, ports: [5432], env: { POSTGRES_PASSWORD: test } }
 *   ios-journeys:
 *     where: mac
 *     mac: { kind: journey, scheme: App, project: ios/App.xcodeproj, device: iPhone 17 }
 *     run: node e2e/journeys.mjs  # the product's own command, against the simulator
 *     report: e2e/report.json     # brought back from the Mac, and read as any check's
 * ```
 *
 * A check `where: image` runs in a container of the image it names, or the
 * file's `image:`, with the candidate checkout mounted at `/work` and
 * nothing else of the lander's. It runs as a pod in the cell that serves the repo's client
 * (AFK-812, `cells/checks.ts`). Until AFK-641 builds each product's image
 * from its devcontainer.json, the file names a published one. Its
 * services run beside it on a network of the run's own, each reached by its
 * name as host, and also at `<NAME>_HOST` and `<NAME>_PORT` (its first
 * port), with every port at `<NAME>_PORT_<port>`; NAME is the service's
 * name upper-cased. The services subset is the one AFK-641 takes from
 * Compose: image or build, command, env, ports, read-only files, network
 * aliases and a health check.
 *
 * **What `timeout:` bounds in a cell** (AFK-12211). The check's command:
 * where its image has `timeout`, the command runs under it at the check's
 * own `timeout:`, KILLed ten seconds after its TERM, and the check ends
 * `timed_out` with `[afk] timed out after <N>s, its own timeout:`, as a
 * `pod:` member's does and a carried check's (`readings:`). Setup, and a
 * command in an image with no `timeout`, are bounded only by the pod's
 * deadline, `cells/checks.ts`'s `podDeadlineS`: the check's timeout once
 * for setup and once for the command, and ten minutes for their pulls. A
 * run that deadline ends says so, and names its seconds.
 *
 * **Images built from a repo** (AFK-910). A service's `build:` names a
 * Dockerfile and context in the candidate, or with `repo:` and `ref:` in
 * another repo of the product. A check's own `build:` is read from main's
 * tree, as this file is, so a branch can't change the image its own gate
 * runs in. Each is built by BuildKit into Zot as
 * `products/<slug>/check-<check>-<service>`, and pulled by digest. While
 * the files its Dockerfile reads are unchanged, the build is reused. A
 * failed build is the check's error, with BuildKit's output.
 *
 * **Another repo's files** (AFK-910). `repos:` mounts another repo of the
 * product read-only at `/repos/<name>`, at a branch or a commit resolved
 * when the check starts. The check's output names the commit it read.
 *
 * **Services beside a Mac check** (AFK-910). A `where: mac` check's
 * services run on afk's side, as an image check's do. The Mac's agent
 * listens on its own loopback, on a port it picks for that job alone, and
 * passes each connection back to afk, which connects it to the service.
 * The steps and the test runner see `<NAME>_HOST` (127.0.0.1), `<NAME>_PORT`
 * and `<NAME>_PORT_<port>` with the Mac's ports, so a simulator reaches a
 * service at 127.0.0.1. A test's `env:` may name them as `${POSTGRES_PORT}`.
 * The listeners close when the job ends. It is AFK-681's tunnel turned
 * round.
 *
 * **Journeys on the simulator** (AFK-1858). A `where: mac` check of
 * `kind: journey` runs the product's own command, `run:`, against a
 * simulator, in the place a Mac's build runs (a VM on a VM host). The job
 * runs `steps`, builds the scheme for the simulator, and boots a fresh
 * device of the type `device:` names, in a device set of the job's own.
 * It installs the app there, and starts afk's pinned idb companion beside
 * it. With `appium: true`, it starts afk's Appium too, which only a Mac
 * that builds on its own disk has, so a VM refuses it. The command
 * is told `AFK_SIM_UDID`, `AFK_SIM_SET`, `AFK_APP`, `AFK_APP_BUNDLE_ID`,
 * `IDB_COMPANION` (the companion's socket, as a session's `idb` is),
 * `AFK_SIM_INSPECTOR` (the simulator's web inspector socket, where it has
 * one) and `APPIUM_URL`, besides the services' variables, so the product
 * picks its own driver. Its `report:` is brought back from the Mac with the
 * job, and read as an image check's is, so its journeys gate a landing.
 * The device is shut down and deleted when the job ends.
 *
 * **Lanes** (AFK-954). A file's gating checks run side by side, unless
 * they name a `lane:`. The checks of one lane run one after another, in the
 * file's order, while other lanes, and each check that names none, run
 * beside them. Every check of a lane runs even after one before it fails,
 * so a landing reports each failure under its own name, with its own limit
 * and output, and a lane's peak is its largest check's rather than their
 * sum. A scheduled check runs alone, so it takes no lane.
 *
 * **Needs** (AFK-4127). A gating check may name other gating checks of the
 * file in `needs:`. It starts only once each has passed, and where one
 * failed, timed out, could not run or was stopped, it ends `skipped`, saying
 * which. A landing that runs a check runs its needs too, whatever paths they
 * declare. A need may declare `keep:`, paths in the checkout or under
 * `/cache` that it leaves for the checks that need it: in a cell, a
 * container beside the check sends them to the cell's agent once the check
 * has passed, on a token the check never sees, and each check that needs it
 * finds them at the same paths, unpacked after setup. They are kept for that
 * run of the checks alone, and discarded as it ends. The parser
 * refuses a need it can't follow: a name of no check, a scheduled check, a
 * Mac check needing one that keeps, two needs keeping the same path, or a
 * loop through needs and lanes. A scheduled check runs alone, so it takes
 * neither.
 *
 * **Keys** (AFK-4128). A check that declares `keep:` may declare `key:`,
 * globs as `paths:` takes them. On a landing in a cell, such a check isn't
 * run where a passing run that a landed landing published matches it, and
 * that run's kept paths are used: matched on the client, product and repo,
 * the digest of the check's image, its command and env, setup's commands and
 * image and the lockfiles, the content of every file its key's globs name,
 * and its needs' own keys, each of which must declare one. The cell pins the
 * check's image and setup's to their digests; a need's image is keyed by its
 * name alone, so a need that runs in another image names it by digest. **A
 * key must name every file its check reads**, or a stale output is served. A run whose key
 * matched nothing runs the check and uses its output in that landing alone,
 * and publishes it only once the landing lands; a failed or abandoned
 * landing's is discarded. A check that only judges keeps nothing, so it takes
 * no key and always runs where its `paths:` say: reuse saves only the making
 * of something main's own code would make. Nor does a check that hands files
 * back, which a reused check never would, or one that reads another repo,
 * which its key can't name.
 *
 * **Warm** (AFK-13247). A check whose command keeps its own incremental
 * state, such as a typechecker's build info, may declare `warm:`, paths as
 * `keep:` takes them. On a landing in a cell, its pod starts from the copy
 * of those paths that the last landed landing's run of it left, copied in
 * after setup and setup's own copy is sent, and once the check has passed
 * it sends them back, to be kept only once its landing lands; a failed or
 * abandoned landing's is discarded. The copy is matched on the client,
 * product, repo and check, its command, image and env, setup's commands
 * and image and the lockfiles, so a change to any of them starts cold. A
 * run with no landing behind it (a release's, a schedule's, a scan's) and a
 * floor's run start cold and send nothing. **The check's own output must be
 * the same warm as cold**, since a warm start trusts what an earlier landing
 * left: `scripts/typecheck-replay.mjs` is how `types` was judged so. A
 * scheduled, sharded, keyed or Mac check takes none.
 *
 * **The paths its landing changes** (AFK-3257). In a cell, a check's
 * container finds them at `AFK_CHANGED_PATHS` (`/afk-changed/paths`,
 * read-only): `pathsOf(change)`, the paths `paths:` is read against, both
 * sides of a rename, one a line, each line ending in a newline. In a train
 * they are its own landing's alone, read against the candidate it was
 * rebased onto. Every check of the landing gets the one list, the lander's
 * own over its additions included, and the file is empty where no landing is
 * behind the run: a scheduled check, a scan or a record run. Setup never
 * gets it. A check that declares a key gets no list, neither the file nor the
 * variable, since later landings whose lists differ reuse its output; nor
 * does any check of a landing that changes a path holding a newline or a
 * carriage return, which says why in its output, nor one run by a cell's
 * agent from before, so an unset variable means the list is unknown.
 *
 * Every container is held to its memory limit (AFK-781). A check that
 * outgrows its limit fails as a check, and nothing else is killed.
 *
 * **Shards** (AFK-4129). In a cell, `shards: N` runs N copies of a check
 * side by side, each a pod and a run of its own, told `AFK_SHARD` (1 to N)
 * and `AFK_SHARDS` (N) to hand its runner's own shard flag. Each keeps its
 * own run, output, place and report, and the lander reads each report. The
 * check passes once every shard has passed; the first shard to fail stops
 * the rest, as any check's failure does (AFK-2483). A landing's pane shows a
 * row a shard ("suite 2 of 4"), its `checking:` line names the check once,
 * and Metrics counts it once, at its slowest shard. N is 2 to 32. A lane
 * runs in turn and shards side by side, and N copies would hand back the
 * same files, so a sharded check takes no `lane:` or `hands_back:`; a Mac
 * check takes none.
 *
 * **Pods** (AFK-5293). In a cell every check is a pod, and each pod pays
 * for its start, its tree, setup's kept copy and setup before its command
 * runs. Checks whose commands take seconds may share that: the gating checks
 * that name one `pod:` run in a single pod, one after another in the file's
 * order, after one tree and one setup. Each is still a run of its own, with
 * its own row, state, output, time, steps and report, and the pod's time
 * before the first command is counted on the first check's row alone. A
 * check that fails, times out at its own `timeout:` or can't run stops the
 * pod's later checks on a landing, as a failure stops the rest (AFK-2483),
 * and each of them ends `stopped`. The pod asks the largest `memory:` and
 * `cpu:` of its checks, since they never run at once, and the timeout its
 * deadline is set from is their timeouts' sum. A check of a pod needs only earlier checks of the
 * same pod, whose kept paths stay in the pod, and no check outside it needs
 * one of its checks. Its checks name one image and all run setup or none,
 * and a pod's check takes no shards, lane, services, hands_back, key, build
 * or repos, each of which is a pod's own. On a Mac a pod's checks run in
 * turn, as a lane's do.
 *
 * **No setup** (AFK-4130). A check that reads nothing setup makes, such as
 * one in an image of its own that never opens `node_modules`, may declare
 * `setup: false`: in a cell its pod runs no setup and restores none of
 * what setup kept, so it neither waits for an install nor holds setup's
 * memory. It may still take `needs:` and `keep:` (AFK-5108): what its needs
 * keep is unpacked before it as it would be after setup, and its key still
 * folds setup's inputs in, which costs it only a rerun where they change. A
 * Mac check, which runs no setup, takes none.
 *
 * **Paths** (AFK-2435). A gating check may declare `paths:`, globs by
 * git's `:(glob)` rules (`*` within a directory, `**` across them, and a
 * bare directory for everything under it). The lander then runs it only
 * where the landing's change, as rebased onto main, touches one of them,
 * and records it `skipped`, with why, where it doesn't. A check that
 * declares none always runs. A change to this file, to any lockfile the
 * lander recognises or to a path the file's `shared:` names runs every
 * check. Which run is read from the diff alone (`checksToRun` in
 * `landing-checks.ts`). A scheduled check runs on main, not on a change, so
 * it takes no paths.
 *
 * **Handing files back** (AFK-2564). A gating check may declare
 * `hands_back:`, globs of the files it regenerates, with `!` before a glob
 * it never owns (`plugin/afk/evals`, then `!plugin/afk/evals/graders`). Where the
 * place can take files back, its container is given an empty directory at
 * `$AFK_HANDS_BACK`: the check writes each file it regenerates under
 * `files/`, at its path in the repo, and each file it removes on a line of
 * `removed`. Once it passes, the lander lands what it handed back as a
 * commit of its own on top of the change, and refuses the landing where any
 * of it falls outside the globs (`hand-back.ts`). Where the place can't (a
 * cell, so far), `AFK_HANDS_BACK` is unset, and the check only verifies.
 * Only a check whose files nothing else reads should declare it: the other
 * checks ran on the tree before the hand-back, and none is run again.
 *
 * **A test report** (AFK-3086). A landing's check may declare `report:`, the
 * path in the checkout where its runner writes a Playwright JSON, JUnit XML
 * or Jest-format JSON report (`test-report.ts`). After the check ends, passed
 * or failed, the lander reads it, and each test that failed and then passed
 * on its runner's own retry takes a sighting on its fix todo
 * (`flaky-tests.ts`). The exit code alone still says whether the check
 * passed.
 *
 * **Readings** (AFK-10240). A check in a cell, a landing's or a scheduled
 * one, may declare `readings:`, the path in the checkout of a small JSON
 * file of figures its own command writes (`check-readings.ts`). After the
 * check ends, passed or failed, afk keeps each figure against the run, or
 * why the file went unread; neither changes how the check ends.
 *
 * The lander reads this file from main, never from the branch it is
 * landing, so a branch cannot change what runs on its own landing.
 */

export type { CheckWhen };
export type CheckWhere = "image" | "mac";

/** An image built from a repo (AFK-910): a Dockerfile, its context, and where they are. */
export interface ImageBuild {
  /** Another repo of the check's product, by name; null for the check's own. */
  repo: string | null;
  /** With `repo`: a branch or a commit, resolved when the check starts. */
  ref: string | null;
  context: string;
  dockerfile: string;
  target: string | null;
  args: Record<string, string>;
}

/** Another repo of the product, mounted read-only at `/repos/<name>` (AFK-910). */
export interface RepoMount {
  name: string;
  /** A branch or a commit. */
  ref: string;
}

/** A file of the candidate's, mounted read-only into a service. */
export interface ServiceFile {
  /** The absolute path in the container. */
  target: string;
  /** The path in the repo. */
  source: string;
}

export interface CheckService {
  name: string;
  /** A published image, or null where it is built. */
  image: string | null;
  build: ImageBuild | null;
  /** The container's arguments, in place of its image's CMD. */
  command: string[] | null;
  files: ServiceFile[];
  /** Names it is reached by besides its own. */
  aliases: string[];
  env: Record<string, string>;
  ports: number[];
  /** A command run inside the container until it exits 0. */
  health: string | null;
  memoryBytes: number;
  /** Its CPU in millicores, or null where neither it nor the file names one. */
  cpuMillis: number | null;
}

export interface MacCheck {
  kind: "build" | "test" | "journey";
  steps: string[];
  project: string | null;
  workspace: string | null;
  scheme: string | null;
  configuration: string | null;
  sdk: string | null;
  destination: string | null;
  swiftPackage: string | null;
  extraArgs: string[];
  xcode: string | null;
  /** A journey check's simulator (AFK-1858): the device type booted fresh for its run, and whether afk starts Appium beside it. */
  journey: { device: string; appium: boolean } | null;
}

export interface Check {
  name: string;
  /**
   * The name its file declares it by, where a landing runs it under another:
   * a check of the base's floor runs as `<name>.main` (AFK-9937), so its runs
   * are told from the branch's of the same name, while `AFK_CHECK` still
   * names it as declared. Absent where it runs under its own name.
   */
  declared?: string;
  /** The shell command, for a check that runs in the image. */
  run: string | null;
  /** The container image a `where: image` check runs in, unless it is built. */
  image: string | null;
  /** Its image built from main's tree (AFK-910). */
  build: ImageBuild | null;
  /** Other repos of the product, mounted read-only at `/repos/<name>`. */
  repos: RepoMount[];
  where: CheckWhere;
  on: CheckWhen;
  /** The lane it runs in, in turn with the lane's other checks (AFK-954), or null to run beside every other. */
  lane: string | null;
  /** The checks of its file it starts only once they have passed (AFK-4127), in the order it names them. */
  needs: string[];
  /** In a cell, the paths it leaves for the checks that need it (AFK-4127): under the checkout, or under `/cache`. */
  keep: string[];
  /**
   * The globs of every file it reads (AFK-4128), or null where it is never
   * reused: on a landing in a cell, while a published run matches it on these
   * files and its inputs, it isn't run and that run's kept paths are used.
   */
  key: string[] | null;
  /**
   * In a cell, the paths a landing's run starts from as the last landed run
   * of it left them, and sends back once it passes (AFK-13247), where it
   * declares any.
   */
  warm?: string[];
  /** How many copies of it run side by side in a cell (AFK-4129), or null where it runs as one. */
  shards: number | null;
  /**
   * False where its pod runs no setup (AFK-4130): a check that reads nothing
   * setup makes, in a cell, starts without setup or setup's kept copy. Absent
   * or true, setup runs before it.
   */
  setup?: boolean;
  /**
   * The pod it shares with the file's other checks of that name (AFK-5293),
   * or absent where it has one of its own: in a cell they run in turn in one
   * pod, after one setup, each still a run of its own; elsewhere they run in
   * turn as a lane's do.
   */
  pod?: string | null;
  /** True where a cell runs its pod on the cell's own pool, never the check pods' (AFK-5380): only the lander's own secrets scan, the accessibility check's read of an install (AFK-4511) and the code-health reading (AFK-10364) set it. */
  cellPool?: boolean;
  /**
   * The CPU architecture its pod needs (AFK-6471), as Kubernetes names it, or
   * absent where any will do: in a cell its pod, and any fall-back of it, runs
   * only on nodes of it, and the check fails where the cell has none.
   */
  arch?: CheckArch;
  /** Which copy this is, where a place ran it as shards (`shardsOf`); null on a check as the file declares it. */
  shard?: CheckShard | null;
  /** The globs a landing must touch for it to run (AFK-2435), or null where it always runs. */
  paths: string[] | null;
  /** The globs of the files it may hand back to land (AFK-2564), `!` before one it never owns, or null where it hands none back. */
  handsBack: string[] | null;
  /** The path in the checkout of the test report its runner writes (AFK-3086), or null where it declares none. */
  report: string | null;
  /** The path in the checkout of the readings file it writes (AFK-10240, `check-readings.ts`); absent or null where it declares none. */
  readings?: string | null;
  /** How often a scheduled check runs, in ms. */
  everyMs: number | null;
  timeoutMs: number;
  /** The container's memory limit, swap included. */
  memoryBytes: number;
  /**
   * Its CPU in millicores, or null where neither it nor the file names one.
   * In a cell (AFK-812) it is the check pod's request and limit.
   */
  cpuMillis: number | null;
  env: Record<string, string>;
  services: CheckService[];
  mac: MacCheck | null;
  /** How it runs only some of its test files, for the test-time run before a Verify round (AFK-11679); absent where it declares none. */
  tests?: CheckTests;
}

/**
 * A check's `tests:` (AFK-11679): the globs of its test files, and a command
 * that runs only those named in `$AFK_TEST_FILES` and writes the check's
 * `report:`, in a pod sized on its own, never the whole check's.
 */
export interface CheckTests {
  files: string[];
  run: string;
  timeoutMs: number;
  memoryBytes: number;
  cpuMillis: number | null;
}

/** A `tests:` run's bounds where it names none: a small pod, since it runs a few files. */
export const TESTS_DEFAULT = { timeoutMs: 5 * 60_000, memoryBytes: 4 * 1024 ** 3, cpuMillis: 2000 } as const;

/** The CPU architectures a check may name (AFK-6471), as `kubernetes.io/arch` names them. */
export const CHECK_ARCHES = ["arm64", "amd64"] as const;
export type CheckArch = (typeof CHECK_ARCHES)[number];

/** The most shards a check may declare (AFK-4129). */
export const MAX_SHARDS = 32;

export interface ChecksFile {
  /** The image checks run in unless one names its own, and setup runs in. */
  image: string | null;
  /** Environment every container of the file is given. */
  env: Record<string, string>;
  /** The memory limit of setup, and of any check or service that names none. */
  memoryBytes: number;
  /** The CPU of setup, and of any check or service that names none, in millicores. */
  cpuMillis: number | null;
  /** Commands run once, before the checks, in a container of the file's image. */
  setup: string[];
  /** Globs a change to which runs every check, whatever paths they declare (AFK-2435). */
  shared: string[];
  /**
   * What a cell keeps of setup's work for later checks of the same product
   * and repo (AFK-4099): paths under the checkout, or under `/cache`. Kept
   * where the lockfiles, setup and its image are the same, and only once
   * the landing that made it has landed.
   */
  keep: string[];
  /**
   * The most of the repo's landings the lander checks at once (AFK-2437),
   * each on main plus the landings ahead of it. Where its checks run in a
   * cell the train takes landings by room, and this is only its ceiling
   * (AFK-4435); absent, room alone bounds it (AFK-8991). On a Mac
   * the lander checks one landing at a time whatever it says. Read from
   * main, as the checks are.
   */
  depth?: number;
  checks: Check[];
}

export const CHECKS_PATH = ".afk/checks.yaml";
export const DEFAULT_CHECK_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_CHECK_MEMORY_BYTES = 3 * 1024 ** 3;

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `90s`, `10m`, `2h`, `1d`, or a bare number of seconds, in ms. */
export function parseDuration(value: unknown, what: string): number {
  if (typeof value === "number" && value > 0) return value * 1000;
  const m = typeof value === "string" ? /^\s*(\d+(?:\.\d+)?)\s*([smhd])\s*$/.exec(value) : null;
  if (!m) throw new Error(`${what} is "${String(value)}": write a duration like 90s, 10m, 2h or 1d`);
  return Number(m[1]) * UNITS[m[2]];
}

function cpuOf(x: unknown, fallback: number | null, what: string): number | null {
  return x === undefined ? fallback : parseCpu(x, what);
}

/** A service or check name as an environment variable's stem. */
export function envName(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function strings(x: unknown, what: string): string[] {
  if (x === undefined || x === null) return [];
  if (typeof x === "string") return [x];
  if (Array.isArray(x) && x.every((s) => typeof s === "string")) return x;
  throw new Error(`${what} must be a command or a list of them`);
}

/**
 * `keep:`'s paths (AFK-4099): each a plain path in the checkout, or one
 * under `/cache`, with no glob, no `.` or `..` part and no empty one, since
 * the cell archives exactly these.
 */
export function keepOf(x: unknown, what = "keep"): string[] {
  if (x === undefined || x === null) return [];
  const list = typeof x === "string" ? [x] : x;
  if (!Array.isArray(list) || !list.every((p) => typeof p === "string")) throw new Error(`${what} must be a path or a list of them`);
  return list.map((raw) => {
    const p = raw.trim().replace(/\/+$/, "");
    const rel = p.startsWith("/cache/") ? p.slice("/cache/".length) : p;
    if (!rel || rel.startsWith("/") || rel.split("/").some((s) => s === "" || s === "." || s === "..") || !/^[A-Za-z0-9._\/@+-]{1,200}$/.test(rel)) {
      throw new Error(`${what}'s "${raw}" is not a path in the checkout or under /cache`);
    }
    return p;
  });
}

/** `depth:` (AFK-2437): a whole number of landings from 1, or none where absent (AFK-4435). */
function depthOf(x: unknown): number | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 1) {
    throw new Error("depth must be a whole number of landings from 1");
  }
  return x;
}

/** A check's `needs:` (AFK-4127): a check's name or a list of them, each once. */
function needsOf(x: unknown, what: string): string[] {
  if (x === undefined || x === null) return [];
  const list = typeof x === "string" ? [x] : x;
  if (!Array.isArray(list) || !list.every((n) => typeof n === "string" && n.trim() !== "")) throw new Error(`${what} must be a check's name or a list of them`);
  const names = list.map((n: string) => n.trim());
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`${what} names ${twice} twice`);
  return names;
}

/**
 * What a file's needs may say (AFK-4127), read once every check is: each
 * names a gating check of the file other than itself; a Mac check needs
 * none that keeps paths, since nothing kept reaches the Mac; no two needs
 * of one check keep the same path, which the later would overwrite; and no
 * check waits on itself, through needs or through a lane, whose checks run
 * in the file's order, so the earlier waits on the later's lane-mate never.
 */
export function needsRefusal(checks: Check[]): string | null {
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const c of checks) {
    for (const n of c.needs) {
      const need = byName.get(n);
      if (n === c.name) return `checks.${c.name}.needs names the check itself`;
      if (!need) return `checks.${c.name}.needs names ${n}, which is no check of this file`;
      if (need.on !== "land") return `checks.${c.name}.needs names ${n}, which runs on a schedule, not on a landing`;
      if (c.where === "mac" && need.keep.length > 0) return `checks.${c.name} runs on the Mac, which gets no paths kept, so it can't need ${n}, which keeps ${need.keep.join(", ")}`;
      // A keyed check's key folds in its needs' (AFK-4128), so each must have one.
      if (c.key && !need.key) return `checks.${c.name} declares a key, but its need ${n} declares none, so what ${n} makes for it is bound by no key`;
    }
    const keptBy = new Map<string, string>();
    for (const n of c.needs) {
      for (const p of byName.get(n)!.keep) {
        const other = keptBy.get(p);
        if (other) return `checks.${c.name}.needs names ${other} and ${n}, which both keep ${p}`;
        keptBy.set(p, n);
      }
    }
  }
  // What each check waits on: its needs, and the check before it in its lane.
  const waits = new Map<string, string[]>(checks.map((c) => [c.name, [...c.needs]]));
  const lastOf = new Map<string, string>();
  for (const c of checks) {
    const lane = laneOf(c);
    if (lane === null || c.on !== "land") continue;
    const before = lastOf.get(lane);
    if (before) waits.get(c.name)!.push(before);
    lastOf.set(lane, c.name);
  }
  const state = new Map<string, "on" | "done">();
  const path: string[] = [];
  const visit = (name: string): string | null => {
    if (state.get(name) === "done") return null;
    if (state.get(name) === "on") return [...path.slice(path.indexOf(name)), name].join(" → ");
    state.set(name, "on");
    path.push(name);
    for (const w of waits.get(name) ?? []) {
      const loop = visit(w);
      if (loop) return loop;
    }
    path.pop();
    state.set(name, "done");
    return null;
  };
  for (const c of checks) {
    const loop = visit(c.name);
    if (loop) return `checks wait on each other in a loop, through needs and lanes: ${loop}`;
  }
  return null;
}

function envOf(x: unknown, what: string): Record<string, string> {
  if (x === undefined || x === null) return {};
  if (!isRecord(x)) throw new Error(`${what} must be a map of names to values`);
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v)]));
}

/** A check's or the file's env, as a repo declares it: without what only the hub sets. */
function declaredEnvOf(x: unknown, what: string): Record<string, string> {
  return withoutHubOnlyEnv(envOf(x, what));
}

function optString(x: unknown): string | null {
  return typeof x === "string" && x.trim() ? x : null;
}

function memoryOf(x: unknown, fallback: number, what: string): number {
  return x === undefined ? fallback : parseMemory(x, what);
}

/** A path inside a repo: relative, and never climbing out of it. */
function repoPath(x: unknown, what: string, fallback?: string): string {
  if (x === undefined && fallback !== undefined) return fallback;
  if (typeof x !== "string" || !x.trim()) throw new Error(`${what} must be a path in the repo`);
  const p = x.trim().replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
  if (p.startsWith("/") || p.split("/").includes("..")) throw new Error(`${what} is "${x}": a path inside the repo, with no ..`);
  return p;
}

/** A list of globs over the repo's paths (AFK-2435): relative, never climbing out, never empty. */
function globsOf(x: unknown, what: string): string[] {
  const list = typeof x === "string" ? [x] : x;
  if (!Array.isArray(list) || !list.every((g) => typeof g === "string" && g.trim())) throw new Error(`${what} must be a glob or a list of them`);
  if (list.length === 0) throw new Error(`${what} is empty: leave it out for a check that always runs`);
  return list.map((g: string) => {
    const p = g.trim().replace(/^\.\/+/, "");
    if (p.startsWith("/") || p.split("/").includes("..")) throw new Error(`${what} has "${g}": a path inside the repo, with no ..`);
    return p;
  });
}

/** A check's `hands_back:` (AFK-2564): globs as `paths:` takes them, any but the first may start `!`. */
function handsBackOf(x: unknown, what: string): string[] {
  const globs = globsOf(x, what);
  if (globs[0].startsWith("!")) throw new Error(`${what} starts with an exclusion: name what it hands back first`);
  for (const g of globs.filter((x) => x.startsWith("!")).map((x) => x.slice(1).trim())) {
    if (!g) throw new Error(`${what} has a bare !`);
    if (g.startsWith("/") || g.split("/").includes("..")) throw new Error(`${what} has "!${g}": a path inside the repo, with no ..`);
  }
  return globs;
}

/** A check's `report:` (AFK-3086), or its `readings:` (AFK-10240): one file's path inside the repo, with no `..`. */
function reportOf(x: unknown, what: string, of = "the report its runner writes"): string {
  if (typeof x !== "string" || !x.trim()) throw new Error(`${what} must be the path of ${of}`);
  const p = x.trim().replace(/^\.\/+/, "");
  if (p.startsWith("/") || p.split("/").includes("..") || p.endsWith("/")) throw new Error(`${what} has "${x}": a file's path inside the repo, with no ..`);
  return p;
}

const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function refOf(x: unknown, what: string): string {
  if (typeof x !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(x.trim()) || x.includes("..")) {
    throw new Error(`${what} must be a branch or a commit`);
  }
  return x.trim();
}

function buildOf(x: unknown, at: string): ImageBuild {
  if (typeof x === "string") x = { context: x };
  if (!isRecord(x)) throw new Error(`${at} must be a context, or a map with dockerfile and context`);
  const repo = x.repo === undefined ? null : optString(x.repo);
  if (x.repo !== undefined && (!repo || !REPO_NAME.test(repo))) throw new Error(`${at}.repo must name a repo of the product`);
  if (repo && x.ref === undefined) throw new Error(`${at} builds from ${repo}, so it names a ref: a branch or a commit`);
  if (!repo && x.ref !== undefined) throw new Error(`${at}.ref is for a build from another repo: the check's own builds what it checks`);
  const context = repoPath(x.context, `${at}.context`, ".");
  return {
    repo,
    ref: repo ? refOf(x.ref, `${at}.ref`) : null,
    context,
    dockerfile: repoPath(x.dockerfile, `${at}.dockerfile`, context === "." ? "Dockerfile" : `${context}/Dockerfile`),
    target: optString(x.target),
    args: envOf(x.args, `${at}.args`),
  };
}

function commandOf(x: unknown, what: string): string[] | null {
  if (x === undefined || x === null) return null;
  if (typeof x === "string") return x.trim().split(/\s+/).filter(Boolean);
  if (Array.isArray(x) && x.every((s) => typeof s === "string" || typeof s === "number")) return x.map(String);
  throw new Error(`${what} must be a list of arguments (or a string with no quoting)`);
}

function filesOf(x: unknown, what: string): ServiceFile[] {
  if (x === undefined || x === null) return [];
  if (!isRecord(x)) throw new Error(`${what} must be a map of container paths to repo paths`);
  return Object.entries(x).map(([target, source]) => {
    if (!target.startsWith("/") || target.split("/").includes("..")) throw new Error(`${what}: "${target}" must be an absolute path in the container`);
    return { target, source: repoPath(source, `${what}["${target}"]`) };
  });
}

function aliasesOf(x: unknown, what: string): string[] {
  const list = x === undefined || x === null ? [] : typeof x === "string" ? [x] : x;
  if (!Array.isArray(list) || !list.every((a) => typeof a === "string" && /^[a-z0-9][a-z0-9.-]*$/i.test(a))) {
    throw new Error(`${what} must be a list of host names`);
  }
  return list as string[];
}

function reposOf(x: unknown, at: string): RepoMount[] {
  if (x === undefined || x === null) return [];
  if (!isRecord(x)) throw new Error(`${at} must be a map of repo names to refs`);
  return Object.entries(x).map(([name, v]) => {
    if (!REPO_NAME.test(name)) throw new Error(`${at}.${name} is not a repo's name`);
    const ref = isRecord(v) ? v.ref : v;
    return { name, ref: refOf(ref, `${at}.${name}`) };
  });
}

function serviceOf(name: string, x: unknown, at: string, memory: number, cpu: number | null): CheckService {
  if (!isRecord(x)) throw new Error(`${at} must be a map with an image or a build`);
  const image = optString(x.image);
  if (image && x.build !== undefined) throw new Error(`${at} names an image and a build: one or the other`);
  if (!image && x.build === undefined) throw new Error(`${at} names no image, and no build`);
  const ports = x.ports === undefined ? [] : x.ports;
  if (!Array.isArray(ports) || !ports.every((p) => Number.isInteger(Number(p)) && Number(p) > 0)) {
    throw new Error(`${at}.ports must be a list of port numbers`);
  }
  return {
    name,
    image,
    build: image ? null : buildOf(x.build, `${at}.build`),
    command: commandOf(x.command, `${at}.command`),
    files: filesOf(x.files, `${at}.files`),
    aliases: aliasesOf(x.aliases, `${at}.aliases`),
    env: envOf(x.env, `${at}.env`),
    ports: ports.map(Number),
    health: optString(x.health),
    memoryBytes: memoryOf(x.memory, memory, `${at}.memory`),
    cpuMillis: cpuOf(x.cpu, cpu, `${at}.cpu`),
  };
}

function macOf(x: unknown, at: string): MacCheck {
  if (!isRecord(x)) throw new Error(`${at} must say what to build or test on the Mac`);
  const kind = x.kind === undefined ? "test" : x.kind;
  if (kind !== "build" && kind !== "test" && kind !== "journey") throw new Error(`${at}.kind is build, test or journey`);
  if (kind !== "journey" && (x.device !== undefined || x.appium !== undefined)) throw new Error(`${at} names a device or appium, which only a journey check takes`);
  if (kind === "journey" && x.swift_package !== undefined) throw new Error(`${at} is a journey check, which builds an app for the simulator, so it takes no swift_package`);
  if (kind === "journey" && (x.device === undefined || optString(x.device) === null)) throw new Error(`${at} is a journey check but names no device: the simulator's device type, like "iPhone 17"`);
  if (x.appium !== undefined && typeof x.appium !== "boolean") throw new Error(`${at}.appium is true or false`);
  const mac: MacCheck = {
    kind,
    steps: strings(x.steps, `${at}.steps`),
    project: optString(x.project),
    workspace: optString(x.workspace),
    scheme: optString(x.scheme),
    configuration: optString(x.configuration),
    sdk: optString(x.sdk),
    destination: optString(x.destination),
    swiftPackage: optString(x.swift_package),
    extraArgs: strings(x.extra_args, `${at}.extra_args`),
    xcode: x.xcode === undefined ? null : String(x.xcode),
    journey: kind === "journey" ? { device: optString(x.device)!, appium: x.appium === true } : null,
  };
  if (!mac.scheme && !(kind === "test" && mac.swiftPackage)) {
    throw new Error(`${at} names no scheme${kind === "test" ? " or swift_package" : ""}`);
  }
  return mac;
}

/**
 * Why a check takes no `report:`, or null where it may declare one: the
 * parser's rule, which the landing-speed reading reads too (AFK-5050), so it
 * never asks a product for a declaration this file would refuse.
 */
export function reportRefusal(c: { on: CheckWhen; where: CheckWhere; mac: Pick<MacCheck, "kind"> | null }): string | null {
  if (c.on === "schedule") return "runs on a schedule, with no landing to read a report for";
  if (c.where === "mac" && c.mac?.kind !== "journey") return "runs xcodebuild or swift test on the Mac, which hands no report back (a journey check does)";
  return null;
}

/**
 * Why a check takes no `readings:` (AFK-10240), or null where it may declare
 * them: its readings come back from a cell with its pod's report, so a Mac
 * check, whose Mac hands nothing like it back, takes none, and nor does a
 * sharded one, each of whose shards would write a file of its own.
 */
export function readingsRefusal(c: { where: CheckWhere; sharded: boolean }): string | null {
  if (c.where === "mac") return "runs on the Mac, which hands no readings back";
  if (c.sharded) return "is sharded, and each shard would write readings of its own";
  return null;
}

/** Test runners a check's command names by their own program (AFK-4943). */
const TEST_RUNNERS = new Set(["vitest", "jest", "mocha", "ava", "jasmine", "karma", "playwright", "cypress", "pytest", "rspec", "phpunit"]);

/** Tools whose `test`, or a `test:` script, runs one, with flags or `run` between (`terraform -chdir=m test`, `npm run test:unit`). */
const TEST_TOOLS = new Set(["go", "cargo", "terraform", "tofu", "swift", "dotnet", "deno", "mvn", "gradle", "gradlew", "npm", "pnpm", "yarn", "bun"]);

/**
 * Whether a check's command runs a test runner (AFK-4943), as the
 * landing-speed reading reads main's declaration: one that declares a
 * `report:` does; otherwise one that names a known runner, or a known tool's
 * `test`, in any of its commands, inside quotes too. One that runs none, such
 * as a typecheck, is timed whole, so no report would time its files. A runner
 * afk doesn't know reads as none, which costs only the words of a tell.
 */
export function runsTestRunner(c: Pick<Check, "run" | "report">): boolean {
  if (c.report !== null) return true;
  if (!c.run) return false;
  return c.run
    .replace(/['"`\\]/g, " ")
    .split(/[;&|()\n]+/)
    .some((command) => {
      const words = command.split(/\s+/).filter(Boolean);
      const tool = words.findIndex((w) => TEST_TOOLS.has(w.split("/").pop()!));
      return words.some((w, i) => TEST_RUNNERS.has(w.split("/").pop()!.replace(/\.[cm]?js$/, "")) || (tool >= 0 && i > tool && /^test(:\S*)?$/.test(w)));
    });
}

function checkOf(name: string, x: unknown, image: string | null, memory: number, cpu: number | null): Check {
  const at = `checks.${name}`;
  if (typeof x === "string") x = { run: x };
  if (!isRecord(x)) throw new Error(`${at} must be a command or a map`);
  const where = x.where === undefined ? "image" : x.where;
  if (where !== "image" && where !== "mac") throw new Error(`${at}.where is image or mac`);
  const on = checkWhenOf(x.on, at);
  const run = optString(x.run);
  if (where === "image" && !run) throw new Error(`${at} has nothing to run`);
  const ownImage = optString(x.image);
  if (ownImage && x.build !== undefined) throw new Error(`${at} names an image and a build: one or the other`);
  if (where === "mac" && x.build !== undefined) throw new Error(`${at} runs on the Mac, which builds no image`);
  if (where === "mac" && x.repos !== undefined) throw new Error(`${at} runs on the Mac, which mounts no other repo`);
  const build = where === "image" && x.build !== undefined ? buildOf(x.build, `${at}.build`) : null;
  const checkImage = build ? null : (ownImage ?? image);
  if (where === "image" && !checkImage && !build) throw new Error(`${at} names no image or build, and the file has no image: to fall back on`);
  if (where === "mac" && x.mac === undefined) throw new Error(`${at} runs on the Mac but has no mac: block`);
  const journey = where === "mac" && isRecord(x.mac) && x.mac.kind === "journey";
  if (journey && !run) throw new Error(`${at} is a journey check with nothing to run: run: is the product's own command, run against the simulator`);
  if (x.lane !== undefined && (typeof x.lane !== "string" || x.lane.trim() === "")) throw new Error(`${at}.lane must be a name`);
  if (on === "schedule" && x.lane !== undefined) throw new Error(`${at} runs on a schedule, alone, so it takes no lane`);
  if (on === "schedule" && x.needs !== undefined) throw new Error(`${at} runs on a schedule, alone, so it takes no needs`);
  if (x.keep !== undefined && on === "schedule") throw new Error(`${at} runs on a schedule, alone, with no check to keep paths for, so it takes no keep`);
  if (x.keep !== undefined && where === "mac") throw new Error(`${at} runs on the Mac, which keeps nothing for other checks, so it takes no keep`);
  // A check that only judges is never reused, so no gate is cut to save time (AFK-4128).
  if (x.key !== undefined && x.keep === undefined) throw new Error(`${at} keeps nothing, so it takes no key: a check that only judges always runs where its paths say, and only what a check makes is reused`);
  if (x.key !== undefined && x.hands_back !== undefined) throw new Error(`${at} hands files back, which a reused check never would, so it takes no key`);
  if (x.key !== undefined && x.repos !== undefined) throw new Error(`${at} reads other repos, which its key can't name, so it takes no key`);
  if (on === "schedule" && x.paths !== undefined) throw new Error(`${at} runs on a schedule, on main, so it takes no paths`);
  if (x.hands_back !== undefined && (on === "schedule" || where === "mac")) throw new Error(`${at} ${on === "schedule" ? "runs on a schedule, with no landing to hand files back to" : "runs on the Mac, which hands no files back"}, so it takes no hands_back`);
  const noReport = x.report === undefined ? null : reportRefusal({ on, where, mac: where === "mac" ? { kind: journey ? "journey" : "test" } : null });
  if (noReport) throw new Error(`${at} ${noReport}, so it takes no report`);
  const noReadings = x.readings === undefined ? null : readingsRefusal({ where, sharded: x.shards !== undefined });
  if (noReadings) throw new Error(`${at} ${noReadings}, so it takes no readings`);
  if (x.shards !== undefined) {
    if (!Number.isInteger(x.shards) || (x.shards as number) < 2 || (x.shards as number) > MAX_SHARDS) throw new Error(`${at}.shards is how many copies run side by side: a whole number from 2 to ${MAX_SHARDS}`);
    if (where === "mac") throw new Error(`${at} runs on the Mac, which runs no shards`);
    if (x.lane !== undefined) throw new Error(`${at} names a lane, whose checks run in turn, and shards, which run side by side: one or the other`);
    if (x.hands_back !== undefined) throw new Error(`${at} is sharded, and its shards would hand back the same files, so it takes no hands_back`);
    if (x.keep !== undefined) throw new Error(`${at} is sharded, and its shards would keep the same paths, so it takes no keep`);
  }
  if (x.pod !== undefined) {
    if (typeof x.pod !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(x.pod)) throw new Error(`${at}.pod is the name of the pod it shares: lower-case letters, digits and dashes`);
    const why =
      on === "schedule" ? "runs on a schedule, alone"
      : where === "mac" ? "runs on the Mac, which runs no pod"
      : x.shards !== undefined ? "is sharded, and each shard is a pod of its own"
      : x.lane !== undefined ? "names a lane, and a pod's checks already run in turn"
      : x.services !== undefined ? "has services, which would serve every check of its pod"
      : x.hands_back !== undefined ? "hands files back, which its pod would hand back only for all its checks at once"
      : x.key !== undefined ? "declares a key, and its pod would run whatever a key reused"
      : x.build !== undefined ? "builds its own image, which the other checks in its pod would run in"
      : x.repos !== undefined ? "reads other repos, which would be mounted for its whole pod"
      : null;
    if (why) throw new Error(`${at} ${why}, so it takes no pod`);
  }
  if (x.setup !== undefined) {
    if (x.setup !== false && x.setup !== true) throw new Error(`${at}.setup is false, for a check that reads nothing setup makes, or left out`);
    if (x.setup === false && where === "mac") throw new Error(`${at} runs on the Mac, where no setup runs, so it takes no setup: false`);
  }
  if (x.arch !== undefined) {
    if (!(CHECK_ARCHES as readonly unknown[]).includes(x.arch)) throw new Error(`${at}.arch is the CPU its pod needs: ${CHECK_ARCHES.join(" or ")}`);
    if (where === "mac") throw new Error(`${at} runs on the Mac, whose CPU afk doesn't pick, so it takes no arch`);
  }
  if (on === "schedule" && x.every === undefined) throw new Error(`${at} runs on a schedule but says not how often (every: 24h)`);
  const services = x.services === undefined ? {} : x.services;
  if (!isRecord(services)) throw new Error(`${at}.services must be a map of names to services`);
  const declared = Object.entries(services).map(([s, v]) => serviceOf(s, v, `${at}.services.${s}`, memory, cpu));
  if (where === "mac") {
    const portless = declared.filter((s) => s.ports.length === 0);
    if (portless.length > 0) throw new Error(`${at}.services.${portless[0].name} names no ports, so nothing on the Mac could reach it`);
  }
  return {
    name,
    run,
    image: where === "image" ? checkImage : null,
    build,
    repos: reposOf(x.repos, `${at}.repos`),
    where,
    on,
    lane: typeof x.lane === "string" ? x.lane.trim() : null,
    needs: needsOf(x.needs, `${at}.needs`),
    keep: x.keep === undefined ? [] : keepOf(x.keep, `${at}.keep`),
    key: x.key === undefined ? null : globsOf(x.key, `${at}.key`),
    shards: x.shards === undefined ? null : (x.shards as number),
    ...warmField(x, at, { on, where }),
    ...(x.setup === false ? { setup: false } : {}),
    ...(typeof x.pod === "string" ? { pod: x.pod } : {}),
    ...(x.arch !== undefined ? { arch: x.arch as CheckArch } : {}),
    paths: x.paths === undefined ? null : globsOf(x.paths, `${at}.paths`),
    handsBack: x.hands_back === undefined ? null : handsBackOf(x.hands_back, `${at}.hands_back`),
    report: x.report === undefined ? null : reportOf(x.report, `${at}.report`),
    ...(x.readings !== undefined ? { readings: reportOf(x.readings, `${at}.readings`, "the readings file it writes") } : {}),
    everyMs: on === "schedule" ? parseDuration(x.every, `${at}.every`) : null,
    timeoutMs: x.timeout === undefined ? DEFAULT_CHECK_TIMEOUT_MS : parseDuration(x.timeout, `${at}.timeout`),
    memoryBytes: memoryOf(x.memory, memory, `${at}.memory`),
    cpuMillis: cpuOf(x.cpu, cpu, `${at}.cpu`),
    env: declaredEnvOf(x.env, `${at}.env`),
    services: declared,
    mac: where === "mac" ? macOf(x.mac, `${at}.mac`) : null,
    ...testsField(x, at, where),
  };
}

/** A check's `warm:` (AFK-13247), where it declares one, or why it takes none, as an error naming the check. */
function warmField(x: Record<string, unknown>, at: string, how: { on: CheckWhen; where: CheckWhere }): Pick<Check, "warm"> {
  if (x.warm === undefined) return {};
  const why = WARM_REFUSALS.find(([refuses]) => refuses(x, how))?.[1];
  if (why) throw new Error(`${at} ${why}, so it takes no warm`);
  return { warm: keepOf(x.warm, `${at}.warm`) };
}

/** What a check that takes no `warm:` is, each with the words that say why. */
const WARM_REFUSALS: [(x: Record<string, unknown>, how: { on: CheckWhen; where: CheckWhere }) => boolean, string][] = [
  [(_, how) => how.on === "schedule", "runs on a schedule, on main, with no landing to start from"],
  [(_, how) => how.where === "mac", "runs on the Mac, which keeps nothing between runs"],
  [(x) => x.shards !== undefined, "is sharded, and its shards would send back the same paths"],
  [(x) => x.key !== undefined, "declares a key, and a reused run makes nothing to start from"],
];

/** Why a check's `tests:` map is refused, in words that follow the check's name, or null where it is sound. */
function testsRefusal(x: Record<string, unknown>, t: Record<string, unknown>, where: CheckWhere): string | null {
  const unknown = Object.keys(t).find((k) => !["files", "run", "timeout", "memory", "cpu"].includes(k));
  const why: [boolean, string][] = [
    [where === "mac", " runs on the Mac, so it takes no tests: its run is a pod of its own"],
    [x.needs !== undefined, " needs other checks, which a tests: run, one pod before a Verify, never runs, so it takes no tests"],
    [x.report === undefined, " declares no report:, which its tests: run writes and afk reads each test's time from"],
    [unknown !== undefined, `.tests has ${unknown}:, which it doesn't know — it takes files:, run:, timeout:, memory: and cpu:`],
    [!optString(t.run), ".tests has nothing to run: run: is a command that runs only the files in $AFK_TEST_FILES"],
  ];
  return why.find(([refuses]) => refuses)?.[1] ?? null;
}

/**
 * A check's `tests:`, as a field to spread (AFK-11679): a map of `files:`
 * and `run:`, with `timeout:`, `memory:` and `cpu:` of its own. Refused on a
 * check that runs on a Mac or needs another, since its run is one pod with
 * nothing before it, and on one with no `report:` for it to write.
 */
function testsField(x: Record<string, unknown>, at: string, where: CheckWhere): { tests?: CheckTests } {
  if (x.tests === undefined) return {};
  const t = x.tests;
  if (!isRecord(t)) throw new Error(`${at}.tests must be a map with files: and run:`);
  const refused = testsRefusal(x, t, where);
  if (refused) throw new Error(`${at}${refused}`);
  const run = optString(t.run) as string;
  return {
    tests: {
      files: globsOf(t.files, `${at}.tests.files`),
      run,
      timeoutMs: t.timeout === undefined ? TESTS_DEFAULT.timeoutMs : parseDuration(t.timeout, `${at}.tests.timeout`),
      memoryBytes: memoryOf(t.memory, TESTS_DEFAULT.memoryBytes, `${at}.tests.memory`),
      cpuMillis: cpuOf(t.cpu, TESTS_DEFAULT.cpuMillis, `${at}.tests.cpu`),
    },
  };
}

/**
 * Parse a checks file. Throws, saying where, on anything it can't run:
 * a check the lander would misread is worse than one it refuses.
 */
export function parseChecks(text: string): ChecksFile {
  // A parse takes many times its text in heap (AFK-8990), so one past what the server can hold is refused before it starts.
  const bytes = Buffer.byteLength(text);
  if (bytes > PARSED_YAML_BYTES) throw new Error(`${CHECKS_PATH} is ${Math.ceil(bytes / 2 ** 20)} MiB, past the ${Math.floor(PARSED_YAML_BYTES / 2 ** 20)} MiB of YAML this server parses (child-output.ts)`);
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new Error(`${CHECKS_PATH} is not YAML: ${(e as Error).message}`);
  }
  if (doc === null || doc === undefined) return { image: null, env: {}, memoryBytes: DEFAULT_CHECK_MEMORY_BYTES, cpuMillis: null, setup: [], shared: [], keep: [], checks: [] };
  if (!isRecord(doc)) throw new Error(`${CHECKS_PATH} must be a map with checks:`);
  const checks = doc.checks === undefined ? {} : doc.checks;
  if (!isRecord(checks)) throw new Error(`${CHECKS_PATH}'s checks: must be a map of names to checks`);
  const memory = memoryOf(doc.memory, DEFAULT_CHECK_MEMORY_BYTES, "memory");
  const cpu = cpuOf(doc.cpu, null, "cpu");
  const parsed = Object.entries(checks).map(([name, c]) => checkOf(name, c, optString(doc.image), memory, cpu));
  const refused = needsRefusal(parsed) ?? podRefusal(parsed);
  if (refused) throw new Error(`${CHECKS_PATH}: ${refused}`);
  return {
    image: optString(doc.image),
    env: declaredEnvOf(doc.env, "env"),
    memoryBytes: memory,
    cpuMillis: cpu,
    setup: strings(doc.setup, "setup"),
    shared: doc.shared === undefined ? [] : globsOf(doc.shared, "shared"),
    keep: keepOf(doc.keep),
    ...(doc.depth === undefined || doc.depth === null ? {} : { depth: depthOf(doc.depth) }),
    checks: parsed,
  };
}

/**
 * The checks as a place runs them (AFK-4129): a sharded check as its
 * shards, each numbered, side by side where it stood; every other as it is.
 */
export function shardsOf(checks: Check[]): Check[] {
  return checks.flatMap((c) => (c.shards ? Array.from({ length: c.shards }, (_, i) => ({ ...c, shard: { index: i + 1, count: c.shards! } })) : [c]));
}

/** What a check runs in turn with (AFK-954, AFK-5293): its lane, or its pod's checks, under a key no lane's name can be; null where it runs beside every other. */
const laneOf = (c: Pick<Check, "lane" | "pod">): string | null => c.lane ?? (c.pod ? `pod ${c.pod}` : null);

/**
 * What a file's pods may say (AFK-5293), read once every check is. A pod's
 * checks share one image, one setup and one node, so they name the same
 * image and arch, and all run setup or none. A pod is whole: a check of it needs only checks of its
 * pod, whose kept paths stay in the pod (one later in the file is a loop
 * through the pod's order, which `needsRefusal` finds), and
 * a check outside it needs none of its checks, since nothing of the pod goes
 * to the cell's agent.
 */
export function podRefusal(checks: Check[]): string | null {
  const at = new Map(checks.map((c) => [c.name, c]));
  const pods = new Map<string, Check[]>();
  for (const c of checks) if (c.pod) pods.set(c.pod, [...(pods.get(c.pod) ?? []), c]);
  for (const [pod, members] of pods) {
    const first = members[0];
    for (const m of members.slice(1)) {
      if (m.image !== first.image) return `checks.${m.name} and checks.${first.name} share pod ${pod}, which runs one image, but name different ones`;
      if ((m.setup !== false) !== (first.setup !== false)) return `checks.${m.name} and checks.${first.name} share pod ${pod}, which runs setup once or not at all, but only one declares setup: false`;
      if (m.arch !== first.arch) return `checks.${m.name} and checks.${first.name} share pod ${pod}, which runs on one CPU, but name different archs`;
    }
  }
  for (const c of checks) {
    for (const n of c.needs) {
      const need = at.get(n);
      if (!need) continue;
      if (c.pod && need.pod !== c.pod) return `checks.${c.name} is in pod ${c.pod}, so it needs only checks of that pod, but needs ${n}`;
      if (!c.pod && need.pod) return `checks.${c.name} needs ${n}, which runs in pod ${need.pod}, so only that pod's checks may need it`;
    }
  }
  return null;
}

/**
 * The checks grouped into what runs side by side (AFK-954): each lane's
 * checks in the file's order, as each pod's are (AFK-5293), and each check
 * in neither alone, the
 * groups in the order their first check comes.
 */
export function lanesOf(checks: Check[]): Check[][] {
  const lanes = new Map<string, Check[]>();
  const out: Check[][] = [];
  for (const c of checks) {
    const key = laneOf(c);
    if (key === null) {
      out.push([c]);
      continue;
    }
    let lane = lanes.get(key);
    if (!lane) {
      lane = [];
      lanes.set(key, lane);
      out.push(lane);
    }
    lane.push(c);
  }
  return out;
}

/** How a run of checks ends early (AFK-2483): which end stops the rest, and what a check it stopped before it began comes back as. */
export interface LaneStop<T> {
  /** Why this end stops the others, or null where it doesn't. */
  stops: (outcome: T, check: Check) => string | null;
  /** A check in a lane that never began, since the stop came first. */
  stopped: (check: Check, why: string) => Promise<T>;
  /**
   * The stop this run shares with another run of the same landing's checks
   * (AFK-9937): the first end that stops either stops both. Absent, the run
   * stops only itself.
   */
  shared?: AbortController;
}

/**
 * What a check waits on before it runs (AFK-4127): its needs, by name, and
 * how they ended. `wait` settles once each has ended, or the run's signal
 * aborts first: null where every need passed; `skip`, a line naming the
 * first that didn't ("build failed"), which comes first even where the
 * signal has aborted too, since that need is why; or `stop`, the signal's
 * reason, where it aborted while a need still ran.
 */
export interface NeedsWait {
  names: string[];
  wait(signal: AbortSignal): Promise<{ skip: string } | { stop: string } | null>;
}

/** How a place reads its outcomes for needs (AFK-4127): which passed, and what a need that didn't did, in a few words ("failed", "timed out"). */
export interface NeedsReading<T> {
  passed: (outcome: T) => boolean;
  ended: (outcome: T) => string;
}

/**
 * Run each check through `run`, a lane's in turn and the lanes side by side,
 * and give back the outcomes in the checks' own order. Given `stop`, the
 * first end it says stops the rest aborts `run`'s signal, with why as its
 * reason, so a check still running ends there, and a lane's checks yet to
 * begin come back from `stop.stopped` without running (AFK-2483).
 *
 * A check with needs (AFK-4127) waits for them. Given `reading`, it is
 * handed to `run` at once with its needs, for the place to record it as
 * waiting and to end it skipped where one didn't pass; without, it is
 * handed over only once they have ended, which orders the checks and no
 * more. A need that isn't among `checks` counts as one that never ran.
 */
export async function inLanes<T>(
  checks: Check[],
  run: (c: Check, signal: AbortSignal, needs: NeedsWait) => Promise<T>,
  stop?: LaneStop<T>,
  reading?: NeedsReading<T>,
): Promise<T[]> {
  const done = new Map<Check, T>();
  const abort = stop?.shared ?? new AbortController();
  // A sharded check's needers wait for every shard (AFK-4129): its end is
  // the first shard that didn't pass, or the last once all have.
  const settle = new Map<Check, (o: T) => void>();
  const byName = new Map<string, Promise<T>[]>();
  for (const c of checks) byName.set(c.name, [...(byName.get(c.name) ?? []), new Promise<T>((resolve) => settle.set(c, resolve))]);
  const ends = new Map<string, Promise<T>>(
    [...byName].map(([name, all]) => [name, all.length === 1 ? all[0] : Promise.all(all).then((os) => (reading ? os.find((o) => !reading.passed(o)) : undefined) ?? os[os.length - 1])]),
  );
  const needsOf = (c: Check): NeedsWait => ({
    names: c.needs,
    async wait(signal) {
      const waits = c.needs.map((n) => ends.get(n) ?? null);
      const aborted = new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
      const all = Promise.all(waits.map((w) => w ?? Promise.resolve(null)));
      await Promise.race([all, aborted]);
      // Read which have ended, without waiting on any still running.
      const ended = await Promise.all(waits.map((w) => (w ? Promise.race([w, Promise.resolve(undefined)]) : Promise.resolve(null))));
      for (let i = 0; i < c.needs.length; i++) {
        const o = ended[i];
        if (o === null) return { skip: `${c.needs[i]} didn't run` };
        if (o !== undefined && reading && !reading.passed(o)) return { skip: `${c.needs[i]} ${reading.ended(o)}` };
      }
      if (ended.some((o) => o === undefined)) return { stop: String(signal.reason) };
      return null;
    },
  });
  const ran = async (c: Check) => {
    const needs = needsOf(c);
    if (!reading && c.needs.length > 0) await needs.wait(abort.signal);
    if (stop && abort.signal.aborted && !reading) return await stop.stopped(c, String(abort.signal.reason));
    return await run(c, abort.signal, needs);
  };
  await Promise.all(
    lanesOf(checks).map(async (lane) => {
      for (const c of lane) {
        let outcome: T;
        if (stop && abort.signal.aborted && c.needs.length === 0) outcome = await stop.stopped(c, String(abort.signal.reason));
        else outcome = await ran(c);
        done.set(c, outcome);
        settle.get(c)!(outcome);
        const why = stop && !abort.signal.aborted ? stop.stops(outcome, c) : null;
        if (why) abort.abort(why);
      }
    }),
  );
  return checks.map((c) => done.get(c)!);
}

/** The checks a sweep runs on main. */
export function scheduledChecks(file: ChecksFile): Check[] {
  return file.checks.filter((c) => c.on === "schedule");
}
