import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * The lander's tests' stand-ins (AFK-4132): the sandbox, the keyed
 * state each stand-in reads, and the bodies of the `vi.mock` factories every
 * lander-*.test.ts file opens with. lander-testing.ts holds the worlds and
 * helpers built on them.
 *
 * It imports nothing of afk's, at run time, because a factory imports it:
 * a factory that imported a module reaching `./db` or `./check-place` would
 * re-enter the module it mocks while that module is still evaluating. And
 * each test file evaluates it in `vi.hoisted`, ahead of its imports, since
 * evaluating it sets `AFK_HOME`, which `./repo-path` reads at module load:
 * a static import is not enough, as vitest loads a file's other imports
 * before it. Vitest gives each file its own module registry, so each file
 * has a home of its own and its own copy of the state below.
 *
 * Each file also mocks `node:child_process` with the exec relay
 * (`execFileStandIn` in exec-relay-testing.ts, AFK-6046), so the lander's
 * git starts from a small process of the file's own: a fork of a worker
 * holding PGlite cost about four times a bare node's, at over a hundred git
 * calls a case. The worlds' own git, `execFileSync` and `spawnSync`, goes
 * through the same mock to a sync relay of its own (AFK-7735). A new lander
 * file opens with that mock too.
 */

/**
 * afk's lander (AFK-648) against real git: a product checkout, its bare repo
 * on afk's remote, and branches pushed under `s/<ref>/`. Where checks run is
 * a place (AFK-1101): a case about the landing's flow runs its checks on a
 * fake place, and a case about what a cell's pods answer on a fake cell
 * (`fakeCell` in lander-testing.ts).
 */
export const sandbox = (() => {
  const home = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-lander-"));
  process.env.AFK_HOME = home;
  // afk's signing key, of this file's own: a case that spoils or widens it
  // would otherwise reach every lander file a shard runs beside it, since a
  // test's secrets are one directory per machine (AFK-5390).
  process.env.AFK_SECRETS_DIR = path.join(/*turbopackIgnore: true*/ home, "secrets");
  process.env.AFK_LANDER_NETWORK_RETRY_MS = "0";
  // A failure on the lander's side goes back at once unless a case runs it again (AFK-4822).
  process.env.AFK_LANDER_REQUEUE_FOR_MS = "0";
  // afk's no-reply domain, so no case asks Tailscale (AFK-1042).
  process.env.AFK_COMMIT_DOMAIN = "afk.test";
  return { home };
})();

// The git of record's App, stood in for: which repos it lands, and for each
// whether GitHub takes its push of main. Keyed by the world's checkout rather
// than one switch for the file: a case that times out under load runs on
// after vitest has moved to the next (and is retried, AFK-770), so a switch it
// flipped would send its neighbour down the App's route (AFK-788).
export type AppRepo = {
  refuse: string | null;
  pushed: string[];
  record: string | null;
  pushedTo?: string[];
  readFails?: number;
  readError?: string;
  readGate?: Promise<void>;
  /** What GitHub answers each push with, a server error a push, before it takes one (AFK-4946). */
  faults?: string[];
  /** The pushes, counted from 1, whose server error came after GitHub had taken them anyway. */
  takenDespite?: number[];
  /** Every push asked, faulted or not. */
  pushCalls?: number;
  /** Run as a push meets its server error, before it throws. */
  onFault?: (call: number) => Promise<void>;
};
export const gitOfRecord = { app: new Map<string, AppRepo>() };
const appOf = (repo: { localPath: string }) => gitOfRecord.app.get(repo.localPath);

// GitHub's main, as the App reads it: a local bare standing in.
async function fetchRecordStandIn(repo: { localPath: string }, gitDir: string, branch: string, into: string) {
  // A read that fails as the App's did while the hub's disk was full (AFK-4822).
  const app = appOf(repo);
  if (app?.readFails) {
    app.readFails--;
    await app.readGate;
    throw new Error(app.readError ?? "Reading acme/x main as the App failed: ENOSPC: no space left on device, write");
  }
  const record = app?.record;
  if (!record) return null;
  // As GitHub's ls-remote: a branch it hasn't got is null, not an error.
  const sha = execFileSync("git", ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], { cwd: record, encoding: "utf8" }).trim();
  if (!sha) return null;
  execFileSync("git", ["fetch", "-q", record, `+refs/heads/${branch}:${into}`], { cwd: gitDir });
  return sha;
}

// Pushing to the record where a case gave one, at main or the line's branch (AFK-1060).
async function pushMainStandIn(repo: { localPath: string }, opts: { to?: string | null } = {}) {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo.localPath, encoding: "utf8" }).trim();
  const app = appOf(repo)!;
  const call = (app.pushCalls = (app.pushCalls ?? 0) + 1);
  if (app.refuse) throw new Error(app.refuse);
  const branch = opts.to ?? "main";
  // As the real one reads the record first: a push GitHub took despite its error is there.
  const head = app.faults && app.record ? execFileSync("git", ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], { cwd: app.record, encoding: "utf8" }).trim() : null;
  if (head === sha) return { repo: "acme/x", branch, pushed: sha, before: head, upToDate: true };
  const fault = app.faults?.shift();
  if (fault) {
    if (app.record && app.takenDespite?.includes(call)) execFileSync("git", ["push", "-q", app.record, `${sha}:refs/heads/${branch}`], { cwd: repo.localPath });
    await app.onFault?.(call);
    throw new Error(fault);
  }
  app.pushed.push(sha);
  (app.pushedTo ??= []).push(branch);
  if (app.record) execFileSync("git", ["push", "-q", app.record, `${sha}:refs/heads/${branch}`], { cwd: repo.localPath });
  return { repo: "acme/x", branch, pushed: sha, before: null, upToDate: false };
}

// The record's branch as the App reads it after a push's last server error (AFK-4946).
async function recordHeadStandIn(repo: { localPath: string }, branch: string) {
  const record = appOf(repo)?.record;
  if (!record) return null;
  return execFileSync("git", ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], { cwd: record, encoding: "utf8" }).trim() || null;
}

export function gitOfRecordStandIn(real: Record<string, unknown>) {
  return {
    ...real,
    readApp: () => (gitOfRecord.app.size === 0 ? null : { appId: 1 }),
    // What the lander itself asks. Unmocked, it reads the suite's shared
    // secrets directory, and passed only where git-of-record.test.ts had left
    // an App there: never in a fresh check container (AFK-712).
    readAppReady: async () => (gitOfRecord.app.size === 0 ? null : { appId: 1 }),
    installations: async () => [],
    // Another host's entries (AFK-2635) take the real route, past the App's stand-in.
    recordRoute: (repo: { localPath: string; remoteUrl: string | null; autoPush: boolean }, _i: unknown, _o: unknown, hosts: never[] = []) =>
      appOf(repo) ? "app-main" : (real.recordRoute as (...a: unknown[]) => string)(repo, [], [], hosts),
  };
}

/**
 * The App's routes (AFK-9812), kept in the case as the App is: a repo the
 * case lands through the App needs no land use in the store, and each git
 * call as the App goes to the case's local bare.
 */
export function appRoutesStandIn(real: Record<string, unknown>) {
  return {
    ...real,
    readAppRoutes: async () => [],
    pushMainThroughApp: pushMainStandIn,
    recordHeadThroughApp: recordHeadStandIn,
    fetchRecordThroughApp: fetchRecordStandIn,
  };
}

// A client's git connections' land routes (AFK-2635, AFK-9811), kept in the
// case rather than the store: the adapter itself is real, and pushes to a
// real git host.
export const gitHosts = { list: [] as unknown[], scan: undefined as import("./git-hosts").Keyscan | undefined };
export async function gitHostsStandIn(real: typeof import("./connections/land-routes")) {
  const hosts = await import("./git-hosts");
  const routes = () => gitHosts.list as import("./git-hosts").HostRoute[];
  return {
    ...real,
    readLandRoutes: async () => routes(),
    pushMainThroughConnection: (repo: Parameters<typeof real.pushMainThroughConnection>[0]) => hosts.pushMainToHost(repo, { routes: routes(), scan: gitHosts.scan, to: repo.pushBranch }),
    fetchRecordThroughConnection: (repo: Parameters<typeof real.fetchRecordThroughConnection>[0], gitDir: string, branch: string, into: string) =>
      hosts.fetchRecordFromHost(repo, gitDir, branch, into, { routes: routes(), scan: gitHosts.scan }),
  };
}

// The Mac service, stood in for: what a Mac check's job was asked to do.
export const macJobs = { asked: [] as Record<string, unknown>[] };
export function macJobsStandIn(real: Record<string, unknown>) {
  return {
    ...real,
    submitBuild: async (kind: string, _session: string, _product: string, r: Record<string, unknown>) => {
      macJobs.asked.push({ kind, ...r });
      return { id: `job-${macJobs.asked.length}`, state: "queued" };
    },
    holdJob: async (id: string) => ({ id, state: "done", log: "Test Suite passed" }),
  };
}

// Where each world's checks run, keyed by its product rather than by a
// process-wide switch such as AFK_HUB, for the reason the App's stand-in is
// keyed (AFK-788). A product that names none runs on the real `placeFor`.
export const places = { of: new Map<string, unknown>() };
export function checkPlaceStandIn(real: typeof import("./check-place")) {
  return { ...real, placeFor: (p: { id: string } | null) => ((p && places.of.get(p.id)) as ReturnType<typeof real.placeFor> | undefined) ?? real.placeFor(p as never) };
}

// A landing's read of the shell, which comes just after it makes sure of
// afk's signing key and before its rebase signs: a case does to the key there
// what a pod's mount of afk-home would (AFK-5390).
export const shells = { onRead: null as null | (() => void) };
export function shellEnvStandIn() {
  return {
    shellEnv: async () => {
      shells.onRead?.();
      return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" };
    },
  };
}
