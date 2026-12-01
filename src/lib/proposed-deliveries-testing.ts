/**
 * The shared world of the proposed-deliveries tests (AFK-9052): the two repos
 * every world starts from, `world()` and the git helpers, which each
 * proposed-deliveries*.test.ts file reads. Each file opens with its own
 * sandbox and mocks, in vi.hoisted and vi.mock, and imports this after them,
 * since the store reads AFK_HOME at module load.
 */
import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Delivery, EvidenceItem } from "./domain/declared-tools";
import type { HelmTargetSpec, TerraformJobTargetSpec } from "./domain/releases";
import { commitFiles, initRepo, writeCommit } from "./git-objects-testing";
import * as storeDeliveries from "./store/bound/deliveries";
import * as storeProducts from "./store/bound/products";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { bareRepoPath, prepareBare } from "./git-remote";
import { proposeAfterLanding } from "./proposed-deliveries";

const db = { ...storeDeliveries, ...storeProducts, ...storeTodoWrites };
/** No confirming call under way on any delivery (AFK-4844). */
export const idle = () => false;

/**
 * Seed `count` finished deliveries of `product` to `target` in `state`, in one
 * statement, each a second newer than the last from `from` (AFK-8983): the
 * rows a gate's read once counted to its limit before reaching the one it judges.
 */
export const newerDeliveries = async (productId: string, target: string, state: Delivery["state"], count: number, from: number) => {
  const { connection } = await import("./store/bound/connection");
  await connection.db
    .prepare(
      `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, job, created_at, finished_at)
       SELECT ? || '-' || g, ?, ?, 'v', ?, '[]', '', 'do', ?::timestamptz + g * interval '1 second', ?::timestamptz + g * interval '1 second'
       FROM generate_series(1, ?) AS g`,
    )
    .run(`newer-${Math.random().toString(36).slice(2)}`, productId, target, state, new Date(from).toISOString(), new Date(from).toISOString(), count);
};

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A checkout's HEAD, from its files where they say: each git spawn can stall several-fold in a check pod (AFK-4701). */
export const headOf = (cwd: string): string => {
  const ref = /^ref: (\S+)/.exec(readFileSync(path.join(cwd, ".git", "HEAD"), "utf8"))?.[1];
  try {
    if (ref) return readFileSync(path.join(cwd, ".git", ref), "utf8").trim();
  } catch {}
  return git(cwd, "rev-parse", "HEAD");
};

/**
 * The two repos every world starts from, and their bare mirrors, made once a
 * file and copied into each world (AFK-4701): each world is still a product
 * of its own, with its own slug and so its own bare repos under the shared
 * GIT_ROOT, and a case's retry copies them afresh. Each file makes them in
 * its own sandbox, with `beforeAll(startRepos)`.
 */
const start = { afk0: "", deploy0: "", dir: "" };
export async function startRepos() {
  start.dir = path.join(process.env.AFK_HOME!, "start");
  // Written in process (AFK-9478), refs as files, checkouts and mirrors alike, since land() moves them by their files (AFK-7540).
  for (const name of ["afk", "deploy"]) initRepo(path.join(start.dir, name));
  const files = (files: Record<string, string>) => [files, Object.keys(files).join(", ")] as const;
  start.afk0 = commitFiles(path.join(start.dir, "afk"), ...files({ "deploy/terraform/modules/hub.tf": "# hub", "deploy/cell/install.sh": "#!/bin/sh", "deploy/hub/install.sh": "#!/bin/sh", "src/app.ts": "// app" }));
  start.deploy0 = commitFiles(path.join(start.dir, "deploy"), ...files({ "afk.commit": `${start.afk0}\n`, "terraform/main.tf": 'module "hub" {\n  source = "../afk/deploy/terraform/modules"\n}\n', "devsquad/values.yaml": "a: 1", "hub/values.yaml": "b: 1" }));
  // Each mirror's main at its checkout's, so prepareBare finds it mirrored and fetches nothing; world() points it at its own checkout's objects.
  for (const [name, tip] of [["afk", start.afk0], ["deploy", start.deploy0]]) {
    const bare = path.join(start.dir, `${name}.git`);
    initRepo(bare, { bare: true, alternates: path.join(start.dir, name, ".git", "objects") });
    writeFileSync(path.join(bare, "refs", "heads", "main"), `${tip}\n`);
    await prepareBare(bare, path.join(start.dir, name));
  }
}


/**
 * An installation like afk-deploy: `deploy` pins `afk` in `afk.commit`, and
 * declares `hub-infra` (its `terraform/` root, running afk's
 * `deploy/terraform/modules`), `fence` (afk's cell script on `devsquad/`)
 * and `hub` (afk's hub script on `hub/`).
 */
export async function world() {
  const p = await db.createProduct(`proposals ${Math.random().toString(36).slice(2)}`);
  const dirs: Record<string, string> = {};
  for (const name of ["afk", "deploy"]) {
    const repo = await db.createProductRepo(p.id, name);
    cpSync(path.join(start.dir, name), repo.localPath, { recursive: true });
    dirs[name] = repo.localPath;
  }
  const product = (await db.getProduct(p.id))!;
  for (const name of ["afk", "deploy"]) {
    const bare = bareRepoPath(product.slug, name);
    cpSync(path.join(start.dir, `${name}.git`), bare, { recursive: true });
    // The mirror reads the checkout's objects in place, so a landing moves only its ref (AFK-7540).
    writeFileSync(path.join(bare, "objects", "info", "alternates"), `${path.join(dirs[name], ".git", "objects")}\n`);
  }
  /**
   * Commit `files` on `repo`'s main and mirror it, as the lander would: the commit written in process and the
   * mirror's main moved by its file, where an add, a commit and the mirror's fetch forked git three times or more
   * (AFK-7540, after AFK-4700), and then a fast-import once (AFK-9478). The checkout's files are left as they were,
   * since nothing reads them.
   */
  const land = async (repo: string, files: Record<string, string>): Promise<string> => {
    const sha = writeCommit(path.join(dirs[repo], ".git"), { files, message: Object.keys(files).join(", "), branch: "main" });
    writeFileSync(path.join(bareRepoPath(product.slug, repo), "refs", "heads", "main"), `${sha}\n`);
    return sha;
  };
  const { afk0, deploy0 } = start;
  const source = { repo: "afk", pin: "afk.commit" };
  const infra: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", namespace: "afk-terraform", credential: null, health: null, source: { ...source, paths: ["deploy/terraform/modules"] } };
  const helm = (script: string): HelmTargetSpec => ({ kind: "helm", repo: "deploy", script, context: "colima", credential: null, health: null, source });
  await db.putDeliveryTarget(product.id, "hub-infra", infra);
  await db.putDeliveryTarget(product.id, "fence", helm("deploy/cell/install.sh devsquad"));
  await db.putDeliveryTarget(product.id, "hub", helm("deploy/hub/install.sh hub"));
  /** Land on `deploy`, and propose as the lander does after it. */
  const landDeploy = async (files: Record<string, string>) => {
    const before = headOf(dirs.deploy);
    const after = await land("deploy", files);
    return { sha: after, proposed: (await proposeAfterLanding(product, { name: "deploy" }, { from: before, to: after }, () => {})).sort() };
  };
  const evaluated = (target: string, version: string, opts: { job?: string; empty?: boolean } = {}) =>
    db.recordEvaluation({
      productId: product.id,
      target,
      version,
      changes: opts.empty ? [] : [{ adapter: "helm", what: "release", where: target, from: "a", to: "b" } as never],
      changeText: opts.empty ? "(no change)" : "~ release",
      pins: {},
      sessionId: "s-ops",
      job: opts.job ?? "ops_manager",
    });
  /** An open todo waiting on `target` carrying `repo` at `commit`. */
  const waiting = async (title: string, target: string, repo: string, commit: string) => {
    const t = await db.createTodo(product.id, title, { creator: "agent" });
    await db.setTodoAwait(BY_PLATFORM, t.id, { kind: "delivery", target, repo, commit });
    return t;
  };
  return { product, land, landDeploy, afk0, deploy0, evaluated, waiting };
}

/**
 * The bounds of the cases that fork git most (AFK-7540). The lander's check pods stall spawns at times: in the
 * sighting's landing the suite ran 5 CPUs throttled in a fifth of its periods, and seven tests in four files timed
 * out. With a `git` first on PATH that sleeps 0.25 s, the least delay that failed the sighted pin-move case on main
 * at `--retry=0` in every run (0.2 s passed it), these cases timed out at 15 s on main. With land() one fast-import
 * and the subject reading a root's module sources once a landing, the fixture forks git once a landing, and the
 * subject's own reads are the rest: the pin-move case, 32 of its 40 spawns, took 9.9 s at most over three
 * whole-file runs and keeps the suite's bound; the cluster-base cases, 32 of 44 and 45 of 55, took 12.2 and 21.3 s;
 * AFK-6527's case, 110 of 126, took 32.7 s. The other cases took 5.8 s at most.
 */
export const SPAWN_HEAVY_BOUND = 30_000;
export const SPAWN_HEAVIEST_BOUND = 60_000;

/** Evidence judged afresh with no line: a target in no chain. */
export const noLines = async () => ({ evidence: [] as EvidenceItem[] });
/** Evidence judged afresh with these lines. */
export const lines = (...evidence: EvidenceItem[]) => async () => ({ evidence });
export const line = (key: string, met: boolean, untilReevaluated = false): EvidenceItem => ({ key, label: key, met, overridable: true, ...(untilReevaluated ? { untilReevaluated: true as const } : {}) });
