/**
 * The lander's tests' shared world (AFK-4132): the places checks run at, the
 * template repos and the worlds copied from them (AFK-3333), and the helpers
 * that push, land and read what a landing did, which every lander-*.test.ts
 * file reads. The stand-ins they run over, and why each file opens with the
 * same mocks, are in lander-stand-ins.ts, which each file imports first.
 */
import { BY_PLATFORM } from "./domain/todos";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { expect, onTestFinished } from "vitest";
import { SERVICE_PREFIX } from "./pod-peaks";
import { gitOfRecord, places, sandbox, type AppRepo } from "./lander-stand-ins";
import * as storeCells from "./store/bound/cells";
import * as storeClients from "./store/bound/clients";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeVerifications from "./store/bound/verifications";
import { bareRepoPath, prepareBare } from "./git-remote";
import { commitFiles, initRepo } from "./git-objects-testing";
import { recorded, type CheckContext, type CheckOutcome, type CheckPlace } from "./check-place";
import { cellPlace } from "./check-place/cell";
import { codeHealthOfBranch, holdClock, holdLanding, landingReport as fullReport, requestLanding, secretsOfBranch } from "./lander";
import { MESSAGE_FILE, PUBLICATION_READING_FOUND } from "./public-guard";
import { AFK_HOME } from "./repo-path";

// Each file's sandbox sets AFK_HOME before anything reads it, so each file
// keeps its home and its stand-in's state to itself: a file
// that loaded ./repo-path before lander-stand-ins.ts fails here, whole. Under
// vitest the bare repos and the lander's clones are under the suite's own
// temporary roots (`GIT_ROOT`, `LANDER_ROOT`) whatever the home, each world's
// apart by its product's random slug.
if (AFK_HOME !== sandbox.home) {
  throw new Error(`the lander's tests read AFK_HOME as ${AFK_HOME}, not their sandbox's ${sandbox.home}: evaluate lander-stand-ins.ts in vi.hoisted, before any import`);
}


/**
 * A place that runs nothing (AFK-1101): every check passes unless `outcome`
 * says otherwise, each recorded as a real place records it, and `during`
 * runs inside each check, where a case can move main under a landing.
 */
export function fakePlace(opts: { during?: (ctx: CheckContext, check: string) => unknown; outcome?: (check: string) => Partial<CheckOutcome> | null } = {}): CheckPlace & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    where: "cell",
    network: "The fake place's network",
    run: async (ctx, _file, checks) =>
      await Promise.all(
        checks.map((c) =>
          recorded(ctx, c.name, async () => {
            asked.push(c.name);
            await opts.during?.(ctx, c.name);
            return { name: c.name, state: "passed", output: "ran nowhere", ...(opts.outcome?.(c.name) ?? {}) };
          }),
        ),
      ),
    scan: async () => ({ state: "passed", output: "ran nowhere" }),
    scanImage: async () => ({ state: "passed", output: "ran nowhere" }),
    record: async () => ({ state: "passed", output: "ran nowhere" }),
    // A read run, such as the lander's code-health reading (AFK-10365), finds nothing: a report of no rows.
    readReport: async () => ({ state: "passed", output: "ran nowhere", report: { text: '"end","0"\n' } }),
    byRoom: async () => null,
    sweepLeftovers: async () => {},
  };
}

/** Run this product's checks at `place` until the case is over. */
export function checksAt(productId: string, place: CheckPlace): CheckPlace {
  places.of.set(productId, place);
  onTestFinished(() => void places.of.delete(productId));
  return place;
}

/** The lander's own checks on every landing (AFK-1146), which a case about main's checks file leaves aside. */
export const OWN_CHECKS = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"];
export const theirRuns = async (id: string) => (await storeLandings.checkRunsOfLanding(id)).filter((r) => !OWN_CHECKS.includes(r.name));
export async function landingReport(...a: Parameters<typeof fullReport>) {
  const report = await fullReport(...a);
  if (Array.isArray(report.checks)) report.checks = (report.checks as { name: string }[]).filter((c) => !OWN_CHECKS.includes(c.name));
  // And those of each attempt set aside (AFK-6351).
  if (Array.isArray(report.checkedBefore)) {
    report.checkedBefore = (report.checkedBefore as { checks: { name: string }[] }[]).map((b) => ({ ...b, checks: b.checks.filter((c) => !OWN_CHECKS.includes(c.name)) }));
  }
  return report;
}

export const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];

/** What a cell's Trivy pod prints for an image with hundreds of findings: their lines, gzipped and base64'd (AFK-1220). */
export const CELL_SCAN_FINDINGS = 300;
export const CELL_SCAN_BLOCK = (() => {
  const target = `zot.cell/products/dq/env-web@sha256:${"a".repeat(64)} (alpine 3.20)`;
  const lines = ["CVE-2026-1028|HIGH|openssl|3.0.0|3.0.1|web (alpine 3.20)"];
  for (let i = 1; i < CELL_SCAN_FINDINGS; i++) lines.push(`CVE-2026-${20000 + i}|HIGH|pkg${i}|1.0.${i}|1.0.${i + 1}|${target}`);
  return `[afk] findings, gzip+base64:\n${gzipSync(lines.join("\n")).toString("base64").replace(/.{76}/g, "$&\n")}\n[afk] end of findings`;
})();

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(/*turbopackIgnore: true*/ cwd, file)), { recursive: true });
  writeFileSync(path.join(/*turbopackIgnore: true*/ cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * The repos a world starts from, built once per set of files in this file
 * and copied for each case (AFK-3333): its checkout's history, the bare repo
 * afk's remote holds for it, and a session's clone of that. The history is
 * written in process (git-objects-testing.ts), a commit for README.md and one
 * for each file as `git commit` wrote them, the checkout's index read from it
 * by one `git read-tree`, the bare repo given the same objects and main, so
 * prepareBare finds main mirrored and starts no git, and the session's clone
 * a copy of the checkout with the origin `git clone` gives it (AFK-14729).
 */
const templates = new Map<string, Promise<{ checkout: string; bare: string; work: string }>>();
function template(files: Record<string, string>) {
  const key = JSON.stringify(Object.entries(files));
  let made = templates.get(key);
  if (!made) {
    made = (async () => {
      const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ sandbox.home, "template-"));
      const checkout = path.join(/*turbopackIgnore: true*/ dir, "checkout");
      initRepo(checkout);
      let tip = commitFiles(checkout, { "README.md": "hi\n" }, "init");
      for (const [f, t] of Object.entries(files)) tip = commitFiles(checkout, { [f]: t }, `add ${f}`);
      git(checkout, "read-tree", "HEAD");
      const bare = path.join(/*turbopackIgnore: true*/ dir, "app.git");
      initRepo(bare, { bare: true });
      cpSync(/*turbopackIgnore: true*/ path.join(checkout, ".git", "objects"), path.join(/*turbopackIgnore: true*/ bare, "objects"), { recursive: true });
      writeFileSync(path.join(/*turbopackIgnore: true*/ bare, "refs", "heads", "main"), `${tip}\n`);
      await prepareBare(bare, checkout);
      // The session's clone is the checkout with what `git clone` adds: origin, its refs, and main tracking it.
      const work = path.join(/*turbopackIgnore: true*/ dir, "work");
      cpSync(/*turbopackIgnore: true*/ checkout, work, { recursive: true });
      const workGit = path.join(/*turbopackIgnore: true*/ work, ".git");
      appendFileSync(path.join(workGit, "config"), `[remote "origin"]\n\turl = ${bare}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n`);
      mkdirSync(path.join(workGit, "refs", "remotes", "origin"), { recursive: true });
      writeFileSync(path.join(workGit, "refs", "remotes", "origin", "main"), `${tip}\n`);
      writeFileSync(path.join(workGit, "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
      return { checkout, bare, work };
    })();
    templates.set(key, made);
  }
  return made;
}

/**
 * A product with a checked-out repo on the lander, its bare repo, and a
 * session's working clone, whose checks run at `place`: a fake by default.
 * Each is a copy of the files' template, the clone's origin pointed at this
 * product's bare repo.
 */
export async function world(files: Record<string, string> = {}, place: CheckPlace = fakePlace(), clientId?: string) {
  const p = await storeProducts.createProduct(`lander ${Math.random().toString(36).slice(2)}`, clientId ? { clientId } : undefined);
  const repo = await storeProducts.createProductRepo(p.id, "app");
  await storeProducts.updateProductRepo(p.id, "app", { lander: true });
  const made = await template(files);
  cpSync(/*turbopackIgnore: true*/ made.checkout, repo.localPath, { recursive: true });
  const product = (await storeProducts.getProduct(p.id))!;
  checksAt(product.id, place);
  const bare = bareRepoPath(product.slug, "app");
  cpSync(/*turbopackIgnore: true*/ made.bare, bare, { recursive: true });
  const work = path.join(/*turbopackIgnore: true*/ sandbox.home, `work-${product.slug}`);
  cpSync(/*turbopackIgnore: true*/ made.work, work, { recursive: true });
  const config = path.join(/*turbopackIgnore: true*/ work, ".git", "config");
  writeFileSync(config, readFileSync(/*turbopackIgnore: true*/ config, "utf8").replace(`url = ${made.bare}\n`, `url = ${bare}\n`));
  return { product, repo: product.repos[0], bare, work };
}

/** A fake cell's built image's platform: that of the pool its pod lands on (AFK-12328), which an agent from before names none of. */
function builtPlatform(b: Record<string, any>, opts: { olderAgent?: boolean }): { platform?: string } {
  return b.pod && !opts.olderAgent ? { platform: `linux/${b.pod.arch ?? "amd64"}` } : {};
}

/** The line of `file` that first holds `mark`, from 1, as gitleaks names a finding's. */
const lineOf = (file: string, mark: string) => readFileSync(/*turbopackIgnore: true*/ file, "utf8").split("\n").findIndex((l) => l.includes(mark)) + 1;

/**
 * How the fake cell's gitleaks pod ends over the tree `tar` holds, by the marks in its files: OOMKilled for OOMME,
 * exit 1 for STOPME, the command's `--exit-code` for LEAKME, and, where the command is a public repo's, whose second
 * step is the publication's reading (AFK-14153), that code with PUBLICATION_READING_FOUND for a line holding
 * PUBLISHME without `gitleaks:allow` in a file but a commit's message.
 */
function scanAnswer(run: string, tar: Buffer, files: string[]): { code: number; reason: string; output: string } {
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ sandbox.home, "scan-"));
  if (tar.length > 0) execFileSync("tar", ["-x", "-C", dir], { cwd: tmpdir(), input: tar });
  const at = (f: string) => path.join(/*turbopackIgnore: true*/ dir, f);
  // tar -t escapes a name's control characters, so a name it lists may be no file's (AFK-3257).
  const read = files.filter((f) => !f.endsWith("/") && existsSync(at(f)));
  const holding = (mark: string) => read.find((f) => readFileSync(at(f), "utf8").includes(mark));
  const found = Number(/--exit-code (\d+)/.exec(run)?.[1] ?? 1);
  if (holding("OOMME")) return { code: 137, reason: "OOMKilled", output: "Killed" };
  if (holding("STOPME")) return { code: 1, reason: "Error", output: "FTL Failed to load config" };
  const leak = holding("LEAKME");
  if (leak) return { code: found, reason: "Error", output: `Finding: key = REDACTED\nRuleID: generic-api-key\nFile: ${leak.replace(/^\.\//, "")}\nLine: ${lineOf(at(leak), "LEAKME")}` };
  const unmarked = (f: string) => !f.endsWith(MESSAGE_FILE) && readFileSync(at(f), "utf8").split("\n").some((l) => l.includes("PUBLISHME") && !l.includes("gitleaks:allow"));
  const published = run.includes(PUBLICATION_READING_FOUND) ? read.find(unmarked) : undefined;
  if (!published) return { code: 0, reason: "Completed", output: "no leaks found" };
  return { code: found, reason: "Error", output: `no leaks found\nFinding: key = REDACTED\nRuleID: aws-access-token\nFile: ${published.replace(/^\.\//, "")}\nLine: ${lineOf(at(published), "PUBLISHME")}\n${PUBLICATION_READING_FOUND}` };
}

/** A check's own command out of the wrapper ownBoundRun sends a lone check in (AFK-12211), or the run as it is. */
export function ownCommandOf(run: string): string {
  const word = /timeout -k \d+ \d+ sh -c '((?:[^']|'\\'')*)'; c=\$\?/.exec(run)?.[1];
  return word === undefined ? run : word.replaceAll(`'\\''`, "'");
}

/** A check's args as the cell was sent them, with `run` its own command and `sent` what was sent. */
const ownArgsOf = (sent: Record<string, any>): Record<string, any> => ({ ...sent, run: ownCommandOf(sent.run), sent: sent.run });

/**
 * A cell, stood in for in the hub's own process: it takes each check from
 * its polls, reads the tree it was offered as the agent would, and answers
 * as the pod would have ended, by the words in the check's command:
 * - `exit-1` fails saying "check said no", `exit-75` exits 75, `net-down`
 *   fails on the network every time, and `net-flaky` (as a check) and
 *   `net-once` (as setup) only the first time; in setup, `exit-1`,
 *   `exit-75` and `net-down` do the same to setup; `registry-504` fails as
 *   Terraform does where GitHub answers a provider download 504 (AFK-6219);
 * - the lander's own gitleaks scan exits its command's `--exit-code`,
 *   naming the file and the line, where the tree holds LEAKME, is OOMKilled where it
 *   holds OOMME, and stops with exit 1 as a fatal error does where it holds
 *   STOPME (AFK-2586); and a public repo's, whose second step is the
 *   publication's reading (AFK-14153), exits it too, printing
 *   PUBLICATION_READING_FOUND, where a file but a commit's message holds a
 *   line with PUBLISHME and no `gitleaks:allow`: a fake main's config allows;
 * - `slow-…` runs until the hub asks the cell to stop it (AFK-2483), as the
 *   agent then answers, and `exit-1 after-slow` fails only once a `slow-…`
 *   pod has been asked for, so the stop always meets it running;
 * - `lane-…` is answered only once another `lane-…` pod has been asked, at
 *   least 2 ms before, so a check sent beside it started before it ends
 *   (AFK-954), or after 300 ms where none is; and `tick-print` says its
 *   output so far as it runs (AFK-2288), each step once `tickSeen` has seen
 *   the last, or after 300 ms where it is given none or sees nothing
 *   (AFK-14729);
 * - `handback-…` hands files back (AFK-2585) where it is given the
 *   directory: `-ok` gen/out.txt regenerated and gen/old.txt removed,
 *   `-same` only gen/out.txt, `-stray` a file outside gen too, `-leak` a
 *   secret, `-oom` and `-stop` what kills or stops the scan (AFK-2586),
 *   `-escape` a path out of the repo, `-link` a link, and `-fail`
 *   fails after writing; without the directory, as under an agent from
 *   before, it only verifies, and refuses the stale copy;
 * - `report-…` hands its report back gzipped (AFK-3178), `report-red`
 *   failing; `shard-…` answers once all its shards are asked for (AFK-4129),
 *   shard 2 of `shard-red` failing only once `echo fine` has answered, so a
 *   busy hub that asks for it late never sees it stopped (AFK-5113);
 * - an image scan reads {@link CELL_SCAN_BLOCK}'s findings;
 * - an adopt (AFK-4042) joins a pod in `left`, which names each pod a
 *   server's last life left running with the tree it checks, only where the
 *   rerun asks with that tree, and says it checked another one otherwise;
 *   one not in `left` never started (AFK-8733). One in `kept`, a pod that
 *   ended, is answered from its kept answer for the same tree (AFK-5485).
 */
export async function fakeCell(
  cellId: string,
  opts: { olderAgent?: boolean; left?: Map<string, string>; kept?: Map<string, { tree: string; result: Record<string, unknown>; hold?: true }>; tickSeen?: (tail: string) => Promise<unknown> } = {},
) {
  const coordinator = await import("./cells/coordinator");
  const { changedPathsTar, offeredTree, treeArchive } = await import("./cells/checks");
  const asked: { args: Record<string, any>; files: string[] }[] = [];
  /** The file each pod's check finds at `AFK_CHANGED_PATHS` (AFK-3257), as its pod unpacks it, by its pod's name: absent where it is handed none. */
  const changed = new Map<string, string>();
  const built: Record<string, any>[] = [];
  const stopped: Record<string, any>[] = [];
  const scans: Record<string, any>[] = [];
  const adopts: { name: string; candidate: string | undefined; how: string }[] = [];
  const slow = new Map<string, string>();
  const shards = new Map<string, { args: Record<string, any>; taskId: string }[]>();
  const afterSlow: (() => void)[] = [];
  const afterFine: (() => void)[] = [];
  const seenOnce = new Set<string>();
  /** How many `lane-…` pods were asked for, and the answers held until another is. */
  let lanesAsked = 0;
  const lanesHeld = new Set<() => void>();
  let fineAnswered = false;
  let running = true;
  const NET = "npm error request to https://registry.npmjs.org/x failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org";
  const FLAKY = "curl: (28) Failed to connect to registry.npmjs.org port 443 after 10002 ms: Timeout was reached, Connection timed out";
  /** How a step ends by the words in its command; null for a pass. */
  const endOf = (cmd: string, key: string): { code: number; reason: string; output: string } | null => {
    if (cmd.includes("exit-1")) return { code: 1, reason: "Error", output: "check said no" };
    if (cmd.includes("exit-75")) return { code: 75, reason: "Error", output: "corepack: offline" };
    if (cmd.includes("net-down")) return { code: 1, reason: "Error", output: NET };
    if (cmd.includes("registry-504")) return { code: 1, reason: "Error", output: "Error: Failed to install provider\n\nError while installing azure/azapi v2.13.0: github.com: bad response code:\n504" };
    if ((cmd.includes("net-flaky") || cmd.includes("net-once")) && !seenOnce.has(key)) {
      seenOnce.add(key);
      return { code: 1, reason: "Error", output: cmd.includes("net-once") ? "getaddrinfo EAI_AGAIN registry.npmjs.org" : FLAKY };
    }
    return null;
  };
  const answer = (taskId: string, result: Record<string, unknown>) => coordinator.reportTask(cellId, taskId, { ok: true, result });
  /**
   * The cell's error for a pod whose check never ran, or null: an image named
   * unpullable never pulls (AFK-10003), its agent naming the container stuck
   * on it, and no node takes a check run `unplaced` before its deadline
   * (AFK-14834), `unplaced-once` only the first time.
   */
  const neverRan = (args: Record<string, any>): string | null => {
    const pulls: [string, unknown][] = [["check", args.image], ["setup", args.setup ? args.setupImage : null], ...(args.services ?? []).map((v: Record<string, any>) => [`${SERVICE_PREFIX}${v.name}`, v.image] as [string, unknown])];
    const unpulled = pulls.find(([, image]) => typeof image === "string" && image.startsWith("unpullable"));
    if (unpulled) return `${unpulled[0]}: ErrImagePull: rpc error: code = NotFound desc = failed to pull and unpack image "zot.cell/mirror/${unpulled[1]}": not found`;
    if (!args.run.startsWith("unplaced")) return null;
    if (args.run === "unplaced-once" && seenOnce.has(args.run)) return null;
    seenOnce.add(args.run);
    return "no node took the check's pod: 0/1 nodes are available: 1 Insufficient memory. preemption: 0/1 nodes are available: 1 No preemption victims found for incoming pod.";
  };
  /** A `lane-…` pod's answer, 2 ms after the later of two asks, so each run's start is stamped a whole millisecond before the other's end. */
  const answerLane = (taskId: string, result: Record<string, unknown>) => {
    const go = () => void setTimeout(() => answer(taskId, result), 2);
    if (++lanesAsked > 1) {
      for (const held of lanesHeld) held();
      lanesHeld.clear();
      go();
      return;
    }
    const fallback = setTimeout(() => {
      lanesHeld.delete(release);
      answer(taskId, result);
    }, 300);
    const release = () => {
      clearTimeout(fallback);
      go();
    };
    lanesHeld.add(release);
  };
  /** Once `tickSeen` has seen a `tick-print` tail, or after 300 ms. */
  const seen = (tail: string) => Promise.race([opts.tickSeen?.(tail) ?? new Promise(() => {}), new Promise((r) => setTimeout(r, 300))]);
  const loop = (async () => {
    while (running) {
      const orders = await coordinator.poll(cellId, 200);
      for (const cmd of "commands" in orders ? orders.commands : []) {
        // A check's own image (`build:`) is built in the cell first (AFK-638).
        if (cmd.action === "image-build") {
          const b = cmd.args as unknown as Record<string, any>;
          built.push(b);
          const name = b.images[0].name;
          const ref = `zot.cell/products/${b.product}/check-${name}@sha256:${"c".repeat(64)}`;
          const platform = builtPlatform(b, opts);
          coordinator.reportTask(cellId, cmd.taskId, { ok: true, result: { images: { [name]: { ref, repository: ref.split("@")[0], digest: `sha256:${"c".repeat(64)}`, tag: b.sha, ...platform } }, chart: null, output: "built" } });
          continue;
        }
        if (cmd.action === "check-stop") {
          const a = cmd.args as unknown as Record<string, any>;
          stopped.push(a);
          const task = slow.get(a.name);
          if (task) answer(task, { setup: null, check: null, error: "the check's pod was removed before it finished" });
          coordinator.reportTask(cellId, cmd.taskId, { ok: true, result: { removed: Boolean(task) } });
          continue;
        }
        if (cmd.action !== "check") continue;
        // A lone check's command comes wrapped (AFK-12211): answer by its own, keeping what was sent as `sent`.
        const args = ownArgsOf(cmd.args as unknown as Record<string, any>);
        const listed = args.changed ? offeredTree(cellId, args.changed) : null;
        if (listed && "paths" in listed) changed.set(args.name, execFileSync("tar", ["-xOf", "-", "paths"], { cwd: tmpdir(), input: changedPathsTar(listed.paths), encoding: "utf8" }));
        const tree = offeredTree(cellId, args.tree);
        const chunks: Uint8Array[] = [];
        if (tree && "gitDir" in tree) for await (const c of treeArchive(tree.gitDir, tree.sha) as unknown as AsyncIterable<Uint8Array>) chunks.push(c);
        const tar = Buffer.concat(chunks);
        // A tree with no files offers an empty archive, which tar won't list.
        const files = tar.length === 0 ? [] : execFileSync("tar", ["-t"], { cwd: tmpdir(), input: tar, encoding: "utf8" }).split("\n").filter(Boolean);
        // The lander's own secrets scan (AFK-1146) runs on every landing, over the tree it was offered.
        if (args.run.includes("gitleaks")) {
          scans.push(args);
          const check = scanAnswer(args.run, tar, files);
          answer(cmd.taskId, { setup: null, check, error: null });
          continue;
        }
        // A pod a server's last life left running (AFK-4042), by name with the tree it checks: joined only for the same tree (AFK-8733).
        if (args.adopt) {
          // An ended pod's answer the agent kept (AFK-5485), given only for the same tree.
          const was = opts.kept?.get(args.name);
          if (was) {
            // One held is never answered, as an agent that doesn't reach the hub.
            if (was.hold) continue;
            const how = was.tree === args.candidate ? "kept" : "lost";
            adopts.push({ name: args.name, candidate: args.candidate, how });
            answer(cmd.taskId, how === "kept" ? { ...was.result, adopted: { how, pod: args.name } } : { setup: null, check: null, error: "it checked another tree than this run's", adopted: { how, pod: args.name, why: "it checked another tree than this run's" } });
            continue;
          }
          const tree = opts.left?.get(args.name);
          const how = tree === undefined ? "unstarted" : tree === args.candidate ? "joined" : "lost";
          adopts.push({ name: args.name, candidate: args.candidate, how });
          const adopted = how === "lost" ? { how, pod: args.name, why: "it checked another tree than this run's" } : { how, pod: args.name };
          answer(cmd.taskId, how === "joined" ? { setup: null, check: { code: 0, reason: "Completed", output: "fine" }, error: null, adopted } : { setup: null, check: null, error: how === "lost" ? adopted.why : null, adopted });
          continue;
        }
        asked.push({ args, files });
        const unrun = neverRan(args);
        if (unrun) {
          answer(cmd.taskId, { setup: null, check: null, error: unrun });
          continue;
        }
        const setupEnd = args.setup ? endOf(args.setup, `setup ${args.setup}`) : null;
        const setup = args.setup ? setupEnd ?? { code: 0, reason: "Completed", output: "setup" } : null;
        if (setupEnd) {
          answer(cmd.taskId, { setup, check: null, error: null });
          continue;
        }
        if (args.run.startsWith("handback-")) {
          const given = args.handsBack === true && !opts.olderAgent;
          const b64 = (t: string) => Buffer.from(t).toString("base64");
          const out = (t: string) => ({ path: "gen/out.txt", content: b64(t) });
          const backs: Record<string, unknown> = {
            "handback-ok": { files: [out("regenerated\n")], removed: ["gen/old.txt"], odd: [] },
            "handback-same": { files: [out("regenerated\n")], removed: [], odd: [] },
            "handback-stray": { files: [out("regenerated\n"), { path: "elsewhere.txt", content: b64("x\n") }], removed: [], odd: [] },
            "handback-leak": { files: [out("LEAKME\n")], removed: [], odd: [] },
            "handback-oom": { files: [out("OOMME\n")], removed: [], odd: [] },
            "handback-stop": { files: [out("STOPME\n")], removed: [], odd: [] },
            "handback-escape": { files: [{ path: "../escaped.txt", content: b64("x\n") }], removed: [], odd: [] },
            "handback-link": { files: [], removed: [], odd: ["gen/link"] },
            "handback-fail": { files: [out("regenerated\n")], removed: [], odd: [] },
            // Packed, as a pod the hub asked to pack posts it (AFK-12596), and one that unpacks past what a cell returns.
            "handback-packed": { files: [{ path: "gen/out.txt", gzip: gzipSync("regenerated\n").toString("base64") }], removed: ["gen/old.txt"], odd: [] },
            // A getter, so the 64 MiB it unpacks to is made only for the run that asks for it.
            get "handback-bomb"() {
              return { files: [{ path: "gen/out.txt", gzip: gzipSync(Buffer.alloc(64 * 1024 ** 2 + 1)).toString("base64") }], removed: [], odd: [] };
            },
          };
          const code = args.run === "handback-fail" ? 1 : 0;
          const ran = { setup, check: { code, reason: code ? "Error" : "Completed", output: "regenerated" }, error: null, ...(opts.olderAgent ? {} : { handBack: backs[args.run] }) };
          const stale = { setup, check: { code: 1, reason: "Error", output: "gen/out.txt is stale: run the generator" }, error: null };
          answer(cmd.taskId, given ? ran : stale);
          continue;
        }
        // A check that declares a report (AFK-3178): its pod hands the report
        // back gzipped, passed or failed; an agent from before sends none.
        if (args.run.startsWith("report-")) {
          const flaky = JSON.stringify({ testResults: [{ name: "/work/src/memo.test.ts", assertionResults: [{ ancestorTitles: ["a memo"], title: "reads once", status: "passed", failureMessages: ["AssertionError: expected 2 to be 1"] }] }] });
          const report = opts.olderAgent || typeof args.report !== "string" ? {} : { report: { gzip: gzipSync(flaky).toString("base64") } };
          const code = args.run === "report-red" ? 1 : 0;
          answer(cmd.taskId, { setup, check: { code, reason: code ? "Error" : "Completed", output: code ? "1 test failed" : "fine" }, error: null, ...report });
          continue;
        }
        if (args.run === "tick-print") {
          coordinator.progressTask(cellId, cmd.taskId, { output: "[afk] setup:\nsetup\n[afk] check:\nfirst" });
          void seen("first")
            .then(() => coordinator.progressTask(cellId, cmd.taskId, { output: "[afk] setup:\nsetup\n[afk] check:\nfirst\nsecond" }))
            .then(() => seen("first\nsecond"))
            .then(() => answer(cmd.taskId, { setup, check: { code: 0, reason: "Completed", output: "first\nsecond\nthird" }, error: null }));
          continue;
        }
        if (args.run.startsWith("shard-")) {
          const mine = [...(shards.get(args.run) ?? []), { args, taskId: cmd.taskId }];
          shards.set(args.run, mine);
          if (mine.length < Number(args.env.AFK_SHARDS)) continue;
          for (const s of mine) {
            const n = s.args.env.AFK_SHARD;
            if (args.run === "shard-red") {
              if (n === "2") {
                const fail = () => answer(s.taskId, { setup: null, check: { code: 1, reason: "Error", output: `shard ${n} said no` }, error: null });
                if (fineAnswered) fail();
                else afterFine.push(fail);
              } else slow.set(s.args.name, s.taskId);
              continue;
            }
            const report = JSON.stringify({ testResults: [{ name: `/work/src/s${n}.test.ts`, assertionResults: [{ ancestorTitles: [`shard ${n}`], title: "reads once", status: "passed", failureMessages: ["AssertionError: expected 2 to be 1"] }] }] });
            answer(s.taskId, { setup: null, check: { code: 0, reason: "Completed", output: `shard ${n} of ${s.args.env.AFK_SHARDS}: fine` }, error: null, report: { gzip: gzipSync(report).toString("base64") } });
          }
          continue;
        }
        if (args.run.startsWith("slow-")) {
          slow.set(args.name, cmd.taskId);
          for (const a of afterSlow.splice(0)) a();
          continue;
        }
        if (args.run === "exit-1 after-slow") {
          const fail = () => answer(cmd.taskId, { setup, check: { code: 1, reason: "Error", output: "check said no" }, error: null });
          if (slow.size > 0) fail();
          else afterSlow.push(fail);
          continue;
        }
        const end = endOf(args.run, `check ${args.run}`);
        const result = {
          setup,
          check: end ?? (args.run.includes("image --image-src remote") ? { code: 0, reason: "Completed", output: `INFO\tscanning\n${CELL_SCAN_BLOCK}` } : { code: 0, reason: "Completed", output: "fine" }),
          error: null,
        };
        if (args.run.startsWith("lane-")) answerLane(cmd.taskId, result);
        else answer(cmd.taskId, result);
        if (args.run === "echo fine") {
          fineAnswered = true;
          for (const a of afterFine.splice(0)) a();
        }
      }
    }
  })();
  // Its held poll is woken rather than waited out, which cost each case up to
  // 200 ms (AFK-13116). A wake ends only a poll held at that moment, so it is
  // sent again until the loop has ended.
  onTestFinished(async () => {
    running = false;
    let ended = false;
    const end = loop.then(() => void (ended = true));
    while (!ended) {
      coordinator.wakeCell(cellId);
      await Promise.race([end, new Promise((r) => setTimeout(r, 5))]);
    }
  });
  return Object.assign(asked, { built, stopped, scans, adopts, changed });
}

/**
 * A world whose checks run in a cell of its own, which serves its client, at
 * `place`, the cell's own unless a case wraps it: {@link fakeCell} answers
 * them once a case starts it on `cellId`.
 */
export async function cellWorld(files: Record<string, string> = {}, place: CheckPlace = cellPlace) {
  const w = await world(files, place);
  const client = await storeClients.createClient(`Hub client ${w.product.slug}`);
  const cellId = `cell-${w.product.slug}`;
  await storeCells.addCell(cellId, "Test cell");
  await storeClients.updateClient(client.id, { cellId });
  await storeProducts.updateProduct(w.product.id, { clientId: client.id });
  return { ...w, product: (await storeProducts.getProduct(w.product.id))!, client, cellId };
}

/** A world whose checks run in a cell, and the fake cell that answers them, with what it was asked. */
export async function cellChecks(files?: Record<string, string>) {
  const w = await cellWorld(files);
  return { ...w, asked: await fakeCell(w.cellId) };
}

/**
 * The lander's hold clock (AFK-13114) from 0, moved only by the timers the
 * lander's holds and requeues wait on and by `advance`, until the case is
 * over. Each timer fires on a later turn of the event loop, the earliest
 * first, with the clock moved to when it falls due, so a gap reads exactly
 * what the hold set, however long the try around it took. For a case whose
 * landings wait one at a time: a turn waiting out another's probe would fire
 * its 60 s safety timer at once.
 */
export function movedHoldClock(): { now: () => number; advance: (ms: number) => void } {
  const was = { ...holdClock };
  let now = 0;
  const due: { at: number; fire: () => void }[] = [];
  let driving = false;
  const drive = () => {
    if (driving) return;
    driving = true;
    setImmediate(() => {
      driving = false;
      due.sort((a, b) => a.at - b.at);
      const next = due.shift();
      if (!next) return;
      now = Math.max(now, next.at);
      next.fire();
      if (due.length > 0) drive();
    });
  };
  holdClock.now = () => now;
  holdClock.after = (ms, fire) => {
    const timer = { at: now + ms, fire };
    due.push(timer);
    drive();
    return () => {
      const i = due.indexOf(timer);
      if (i >= 0) due.splice(i, 1);
    };
  };
  onTestFinished(() => {
    Object.assign(holdClock, was);
    // Anything still waiting waits out what is left of it on the real clock.
    for (const t of due.splice(0)) was.after(Math.max(0, t.at - now), t.fire);
  });
  return { now: () => now, advance: (ms) => void (now += ms) };
}

/** Have afk's App land this world's repo, until the case is over. */
export function viaApp(w: { repo: { localPath: string } }, opts: Partial<AppRepo> = {}): AppRepo {
  const app = { refuse: null, pushed: [], record: null, ...opts };
  gitOfRecord.app.set(w.repo.localPath, app);
  onTestFinished(() => void gitOfRecord.app.delete(w.repo.localPath));
  return app;
}

/**
 * Push the work clone's HEAD as `s/<ref>/<branch>`, as afk's remote would
 * take it: the ref written with `update-ref` over the work clone's objects,
 * which the bare repo borrows as an alternate (AFK-13115), rather than a
 * fetch's four processes. Every reader of the bare, a clone or fetch from
 * it and git's http-backend among them, reads those objects as its own.
 */
export function push(bare: string, work: string, ref: string, branch: string) {
  const alternates = path.join(/*turbopackIgnore: true*/ bare, "objects", "info", "alternates");
  const objects = path.join(/*turbopackIgnore: true*/ work, ".git", "objects");
  const held = existsSync(/*turbopackIgnore: true*/ alternates) ? readFileSync(/*turbopackIgnore: true*/ alternates, "utf8").split("\n").filter(Boolean) : [];
  if (!held.includes(objects)) writeFileSync(alternates, [...held, objects, ""].join("\n"));
  git(bare, "update-ref", `refs/heads/s/${ref}/${branch}`, git(work, "rev-parse", "HEAD"));
}

/**
 * Push as `push` did before it borrowed the work clone's objects: a fetch of
 * its HEAD, which brings the bare only what the branch reaches. For a case
 * whose work clone holds a commit the branch doesn't reach, such as one
 * fetched from elsewhere, which an alternate would lend the bare and every
 * clone of it (AFK-13115).
 */
export function fetchPush(bare: string, work: string, ref: string, branch: string) {
  git(bare, "fetch", "-q", work, `+HEAD:refs/heads/s/${ref}/${branch}`);
}

/**
 * What a server that died after moving main and before its push left
 * (AFK-2273, AFK-11218): the branch's commit fast-forwarded onto main in
 * the workspace checkout, and its landing running with `landedSha` stamped,
 * beside the main it moved from (AFK-11423). Its id, that commit and that
 * main; the sweep's takeover resumes it.
 */
export async function leftMoved(w: { product: { id: string }; repo: { localPath: string }; bare: string; work: string }, ref: string, branch: string, opts: { movedFrom?: boolean } = {}) {
  const from = git(w.repo.localPath, "rev-parse", "HEAD");
  commit(w.work, `${branch}.txt`, `${branch}\n`, `Add ${branch} (${ref})`);
  push(w.bare, w.work, ref, branch);
  const head = git(w.bare, "rev-parse", `refs/heads/s/${ref}/${branch}`);
  git(w.repo.localPath, "fetch", "-q", w.bare, `refs/heads/s/${ref}/${branch}`);
  git(w.repo.localPath, "merge", "-q", "--ff-only", "FETCH_HEAD");
  const left = await storeLandings.createLanding({
    productId: w.product.id,
    repoName: "app",
    sessionId: null,
    ref,
    branch,
    headSha: head,
    verificationId: null,
    request: { todoRef: ref, signedOffBy: null, overlaps: [] },
  });
  // As the release before AFK-11423 wrote it, where `movedFrom` is false.
  await storeLandings.updateLanding(left.id, { state: "running", landedSha: head, ...(opts.movedFrom === false ? {} : { movedFrom: from }) });
  return { id: left.id, tip: head, from };
}

/**
 * A Verify round on a Do's pushed branch (AFK-1746), asked as wait_for asks
 * it and recorded as its session would: what a Do's `land` reads.
 */
export async function verifyRound(
  product: Awaited<ReturnType<typeof storeProducts.getProduct>> & {},
  todo: { id: string },
  doSessionId: string,
  branch: string,
  verdict: import("./verify").VerifyVerdict = { verdict: "pass", findings: [] },
  ask: { disputes?: { finding: string; why: string }[]; rulings?: import("./domain/chrome-status").RulingAsk[] } = {},
) {
  const { askVerify, recordVerify } = await import("./verify");
  const { criteriaNumbers } = await import("./criteria-map");
  const { criteriaOfTodos } = await import("./store/bound/journeys");
  const fresh = (await storeProducts.getTodo(todo.id))!;
  // A todo with numbered criteria asks with a map of them, as a Do must (AFK-10641).
  const criteria = criteriaNumbers((await criteriaOfTodos([fresh.ref])).get(fresh.ref) ?? null).map((n) => ({ n, shownBy: "the tests it touches", atBase: "failed at the base" }));
  const asked = await askVerify(product, fresh, doSessionId, { repo: "app", branch, proof: "ran the tests it touches", ...(criteria.length ? { criteria } : {}), ...ask }, secretsOfBranch, codeHealthOfBranch);
  if (typeof asked === "string") throw new Error(asked);
  await storeProducts.setTodoWait(BY_PLATFORM, fresh.id, { on: asked.wait, why: "its Verify" });
  const verify = await storeSessions.createSession("product", product.id, "Verify", "verify");
  expect(await storeVerifications.startVerification(asked.verification.id, verify.id)).toBe(true);
  const r = await recordVerify(verify.id, verdict);
  if (typeof r === "string") throw new Error(r);
  return r.verification;
}

/**
 * Every tail a running check of this product's landings was seen with while
 * `landing` ran (AFK-2288), by check: read from the store as the board would.
 */
export function watchTails(productId: string): { seen: Map<string, string[]>; saw: (check: string, tail: string) => Promise<void>; stop: () => Promise<void> } {
  const seen = new Map<string, string[]>();
  const waiting = new Set<{ check: string; tail: string; done: () => void }>();
  /** Settle each `saw` whose tail has been seen. */
  const wake = () => {
    for (const w of waiting) {
      if (!(seen.get(w.check) ?? []).some((t) => t.endsWith(w.tail))) continue;
      waiting.delete(w);
      w.done();
    }
  };
  let on = true;
  const loop = (async () => {
    while (on) {
      for (const l of await storeLandings.listLandings(productId, "app", 3)) {
        const running = (await storeLandings.checkRunsOfLanding(l.id)).filter((r) => r.state === "running");
        const tails = await storeLandings.checkRunTails(running.map((r) => r.id));
        for (const r of running) {
          const t = tails.get(r.id)?.output;
          const list = seen.get(r.name) ?? [];
          if (t && list.at(-1) !== t) seen.set(r.name, [...list, t]);
        }
      }
      wake();
      await new Promise((r) => setTimeout(r, 40));
    }
  })();
  return {
    seen,
    // Once a tail of `check` ending in `tail` has been seen.
    saw: (check, tail) => new Promise<void>((done) => void waiting.add({ check, tail, done })),
    stop: async () => {
      on = false;
      await loop;
    },
  };
}

export async function land(productId: string, ref: string, branch: string) {
  const role = await storeSessions.createSession("product", productId, "Role");
  const req = { productId, repoName: "app", sessionId: role.id, ref, todoRef: ref, branch };
  const first = await requestLanding(req);
  if (!("preview" in first)) throw new Error("the first call should only preview");
  const { paths, diff } = first.preview;
  const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths, diff } });
  if (!("landing" in second)) throw new Error("the confirming call should land");
  return (await holdLanding(second.landing.id, 60_000))!;
}

