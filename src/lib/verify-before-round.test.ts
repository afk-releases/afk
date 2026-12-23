import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { commitFiles, initRepo } from "./git-objects-testing";
import type { BranchScan } from "./verify";
import type { TestTimesScan } from "./test-times";

/**
 * What `askVerify` refuses before a round opens (AFK-3174): a subject
 * without its ref where main's `.afk/commits.yaml` declares the rule, and on
 * a public repo a branch that names another client; and where main declares
 * `subject_form: statement`, a subject the one-turn reading calls a command
 * (AFK-4572); and on every repo, a secret gitleaks finds in what the
 * branch's commits add or say (AFK-3541); and on afk's own repo on a hub, a
 * line the todo's sessions added to a document that the reading calls ahead
 * of the hub (AFK-10308). Each refusal records no round, so
 * the Do rewords or fixes before a Verify reads anything.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-verify-before-"));
  process.env.AFK_HOME = home;
  return { home };
});

/**
 * The subject reading's model call and the account it runs on (AFK-4572):
 * a subject opening "Make" reads as a command, "Fail" as a call that came
 * back with nothing, and any other as a statement.
 */
const turns = vi.hoisted(() => ({ prompts: [] as string[] }));
vi.mock("./one-turn", async (orig) => ({
  ...(await orig<typeof import("./one-turn")>()),
  oneTurn: async (ask: { call: string; prompt: string }) => {
    turns.prompts.push(ask.prompt);
    if (ask.call === "doc-hub-ahead") return aheadAnswer(ask.prompt);
    if (ask.call !== "subject-form") return null;
    if (ask.prompt.includes("\nFail ")) return null;
    return ask.prompt.includes("\nMake ") ? "command" : "statement";
  },
}));
/**
 * The document reading's answer (AFK-10308): a line saying what a route does refused, a line naming its
 * `hub` delivery passed, and a document whose line says "Fail" as a call that came back with nothing.
 */
const aheadAnswer = vi.hoisted(() => (prompt: string): string | null => {
  if (prompt.includes("Fail the reading")) return null;
  const n = /<document n="(\d+)"[^>]*>\n(?:(?!<\/document>)[\s\S])*?<added>\nA route never closes a loop\./.exec(prompt)?.[1];
  return n ? `${n}: A route never closes a loop.` : "NONE";
});
vi.mock("./session-pick", async (orig) => ({
  ...(await orig<typeof import("./session-pick")>()),
  accountAtLevel: async () => ({ id: "reading-account", name: "Reading", provider: "anthropic", providerSettings: {} }),
}));

/**
 * Where the scan runs (AFK-3541), stood in for: gitleaks over the tree of
 * additions it is offered, as the pinned image reads it. A file holding
 * LEAKME is a finding unless main's config names its path, or its line says
 * `gitleaks:allow` and the command doesn't pass `--ignore-gitleaks-allow`;
 * where the command is a public repo's, whose second step is the
 * publication's reading (AFK-14153), a file but a message whose LEAKME line
 * lacks the marker is a finding there whatever the config says;
 * STOPME stops the scan with exit 1. `down` makes the place answer an error,
 * as an unreachable cell's does, `hang` never answers, and `none` is a dev
 * server's place, which runs nothing.
 */
const place = vi.hoisted(() => ({ none: false, down: false, hang: null as null | (() => void), scans: [] as { run: string; files: string[] }[], reads: 0, readDown: false, readHang: null as null | (() => void), stopped: [] as string[] }));
vi.mock("./check-place", async (orig) => {
  const real = await orig<typeof import("./check-place")>();
  const fs = await import("node:fs");
  const p = await import("node:path");
  const { GITLEAKS_FOUND_EXIT, MAIN_GITLEAKS_CONFIG, PUBLICATION_READING_FOUND } = await import("./public-guard");
  /** How the stood-in gitleaks ends over the files in `dir`, by `run`'s flags, as the place's comment says. */
  const scanned = (dir: string, files: string[], run: string): Omit<import("./check-place").CheckOutcome, "name"> => {
    const config = files.includes(MAIN_GITLEAKS_CONFIG) ? fs.readFileSync(p.join(dir, MAIN_GITLEAKS_CONFIG), "utf8") : "";
    const text = (f: string) => fs.readFileSync(p.join(dir, f), "utf8");
    if (files.some((f) => text(f).includes("STOPME"))) return { state: "failed", exitCode: 1, output: "FTL Failed to load config" };
    const leakIn = (read: string[], honours: boolean, allowed: (f: string) => boolean) =>
      read.find((f) => f !== MAIN_GITLEAKS_CONFIG && !allowed(f) && text(f).split("\n").some((l) => l.includes("LEAKME") && !(honours && l.includes("gitleaks:allow"))));
    const leak = leakIn(files, !run.includes("--ignore-gitleaks-allow"), (f) => config.includes(f.slice(13)));
    if (leak) return { state: "failed", exitCode: GITLEAKS_FOUND_EXIT, output: `Finding: KEY=REDACTED\nFile: ${leak}` };
    // A public repo's second step, the publication's reading (AFK-14153): no config and no message, each marker honoured.
    const published = run.includes(PUBLICATION_READING_FOUND) ? leakIn(files.filter((f) => !f.endsWith(".message")), true, () => false) : undefined;
    if (published) return { state: "failed", exitCode: GITLEAKS_FOUND_EXIT, output: `no leaks found\nFinding: KEY=REDACTED\nFile: ${published}\n${PUBLICATION_READING_FOUND}` };
    return { state: "passed", output: "no leaks found" };
  };
  const run: import("./check-place").CheckPlace["run"] = async (ctx, _file, checks) => {
    const check = checks[0];
    if (place.down) return [{ name: check.name, state: "error", output: "the cell agent didn't answer" }];
    const dir = ctx.tree!.dir;
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(p.join(dir, f)).isFile());
    place.scans.push({ run: check.run ?? "", files });
    if (place.hang) {
      place.hang();
      // A hung scan's pod is stopped past its bound (AFK-14079), each a Verify ask's own, evicting no Do.
      ctx.stops?.signal.addEventListener("abort", () => place.stopped.push(`scan ${ctx.evictsNoDo ? "evicting no Do" : "as a landing"}: ${ctx.stops!.signal.reason}`));
      return new Promise(() => {});
    }
    return [{ name: check.name, ...scanned(dir, files, check.run ?? "") }];
  };
  // The code-health reading's pod (AFK-10365), its own command run on this machine; `readDown` answers as an unreachable cell, `readHang` never answers.
  const readReport: import("./check-place").CheckPlace["readReport"] = async (ctx, _file, check, mounts) => {
    place.reads++;
    if (place.readDown) return { state: "error", output: "the cell agent didn't answer", report: null };
    if (place.readHang) {
      place.readHang();
      mounts.signal?.addEventListener("abort", () => place.stopped.push(`reading ${ctx.evictsNoDo ? "evicting no Do" : "as a landing"}: ${mounts.signal!.reason}`));
      return new Promise(() => {});
    }
    const { runLocally } = await import("./code-health/local-pod.fixture");
    return await runLocally(ctx.clone, ctx.tree!.sha, check);
  };
  return { ...real, placeFor: () => (place.none ? real.placeFor(null) : { ...real.placeFor(null), where: "cell", run, readReport }) };
});

/**
 * The store's document read, failing while `docsRead.down` is set, as a store that doesn't answer (AFK-11532), and its
 * read of the documents naming what a branch removes while `docsRead.namingDown` is (AFK-12959).
 */
const docsRead = vi.hoisted(() => ({ down: false, namingDown: false }));
vi.mock("./store/bound/docs", async (orig) => {
  const real = await orig<typeof import("./store/bound/docs")>();
  return {
    ...real,
    getDoc: async (id: string) => (docsRead.down ? Promise.reject(new Error("the store didn't answer")) : real.getDoc(id)),
    docsMatchingAny: async (...a: Parameters<typeof real.docsMatchingAny>) => (docsRead.namingDown ? Promise.reject(new Error("the store didn't answer")) : real.docsMatchingAny(...a)),
  };
});

/** Main's ref, read as null while `unread.main` is set, as a bare whose HEAD names no branch reads (AFK-11277). */
const unread = vi.hoisted(() => ({ main: false }));
vi.mock("./main-ref", async (orig) => {
  const real = await orig<typeof import("./main-ref")>();
  return { ...real, mainRefOf: async (git: string) => (unread.main ? null : real.mainRefOf(git)) };
});

/**
 * The doc anchors check's bound and worker (AFK-12957): its own unless a case
 * sets a shorter bound, or a stand-in worker that throws or never answers.
 */
const anchorsRun = vi.hoisted(() => ({ bound: null as number | null, worker: null as string | null }));
vi.mock("./doc-anchors/gate", async (orig) => {
  const real = await orig<typeof import("./doc-anchors/gate")>();
  return {
    ...real,
    docAnchorsBefore: (at: import("./doc-anchors/gate").AnchorsChange) => real.docAnchorsBefore(at, { bound: anchorsRun.bound ?? undefined, worker: anchorsRun.worker ?? undefined }),
  };
});

/** The suite reach gate's worker (AFK-14849): its own unless a case sets a stand-in that throws. */
const reachRun = vi.hoisted(() => ({ worker: null as string | null }));
vi.mock("./suite-reach/gate", async (orig) => {
  const real = await orig<typeof import("./suite-reach/gate")>();
  return {
    ...real,
    suiteReachBefore: (at: import("./suite-reach/gate").ReachChange, timesOf: import("./suite-reach/gate").SuiteTimesOf) => real.suiteReachBefore(at, timesOf, { worker: reachRun.worker ?? undefined }),
  };
});

// The subject's git, which `askVerify` and the lander's scan run with `execFile`, starts from a small process of the
// file's own (AFK-6046), as a fork of a worker holding PGlite costs several times one from a bare node (AFK-9667).
// The fixtures' `execFileSync` calls stay forks.
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const docs = await import("./store/bound/docs");
const db = { ...(await import("./store/bound/landings")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")), ...(await import("./store/bound/verify-asks")) };
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify, briefOf, SCAN_BEFORE_ROUND_MS } = await import("./verify");
const { codeHealthOfBranch, secretsOfBranch } = await import("./lander");
const { bareOf } = await import("./delivery/verdicts");
const { NAMES_SEARCHED, NOTICE_LINES } = await import("./removed-names");
const { PUBLICATION_READING_FOUND } = await import("./public-guard");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A product whose repo lands through `land`, main carrying `files`, a Do's todo and a work clone. */
async function world(files: Record<string, string> = {}, repoName = "app") {
  const p = await db.createProduct(`before ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, repoName);
  await db.updateProductRepo(p.id, repoName, { lander: true });
  // main's first commit, written in process as `git add -A` and `git commit` make it (AFK-9667).
  initRepo(repo.localPath);
  commitFiles(repo.localPath, { "README.md": "hi\n", ...files }, "init");
  const product = (await db.getProduct(p.id))!;
  const bare = await bareOf(product, repoName);
  const work = path.join(sandbox.home, `work-${product.slug}`);
  execFileSync("git", ["clone", "-q", bare, work], { cwd: tmpdir() });
  const todo = await db.createTodo(product.id, "Change a", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  return { product, bare, work, todo, doSession, repoName };
}

type World = Awaited<ReturnType<typeof world>>;

/** Commit `text` to a.txt with `message` and push it as the Do's branch; `amend` rewords the tip instead. */
function pushChange(w: World, message: string, opts: { text?: string; amend?: boolean } = {}): string {
  if (!opts.amend) {
    writeFileSync(path.join(w.work, "a.txt"), opts.text ?? "a\n");
    git(w.work, "add", "-A");
  }
  git(w.work, ...AUTHOR, "commit", "-q", ...(opts.amend ? ["--amend"] : []), "-m", message);
  git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
  return git(w.work, "rev-parse", "--short", "HEAD");
}

/** Commit `files` with `message` and push it as the Do's branch. */
function pushFiles(w: World, message: string, files: Record<string, string>): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(w.work, f)), { recursive: true });
    writeFileSync(path.join(w.work, f), text);
  }
  git(w.work, "add", "-A");
  git(w.work, ...AUTHOR, "commit", "-q", "-m", message);
  git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
  return git(w.work, "rev-parse", "HEAD");
}

/**
 * The lander's runs each ask hands `askVerify` (AFK-13119): none, as for a branch they find nothing in, unless the
 * describe reads them with `readRuns`, since the real gitleaks scan and code-health reading each take a reading clone
 * and a dozen git processes on every ask, most of the file's time while every case paid for them.
 */
const NO_RUNS = { scan: async () => null, health: async () => null } satisfies Record<string, BranchScan>;
const runs: { scan: BranchScan; health: BranchScan } = { ...NO_RUNS };
/** The real scan and reading, on the stand-in place, for each case of the describe that calls it. */
function readRuns(): void {
  beforeEach(() => Object.assign(runs, { scan: secretsOfBranch, health: codeHealthOfBranch }));
  afterEach(() => Object.assign(runs, NO_RUNS));
}

const ask = async (w: World, scan = runs.scan) => askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: w.repoName, branch: "a", proof: "p" }, scan, runs.health);
/**
 * `ask`, handing back too a promise that settles once the branch's gitleaks scan has, for a case that moves the
 * scan's bound on a faked clock: the scan and the code-health reading each race the bound, so a case that advances
 * it before the scan has answered meets the scan's notice too (AFK-13109).
 */
function askScanned(w: World): { pending: ReturnType<typeof ask>; scanned: Promise<unknown> } {
  let settle!: () => void;
  const scanned = new Promise<void>((resolve) => (settle = resolve));
  const scan: typeof secretsOfBranch = (...args) => secretsOfBranch(...args).finally(settle);
  return { pending: ask(w, scan), scanned };
}
const rounds = async (w: World) => (await db.verificationsOf(w.todo.id)).length;
/** How each of the todo's asks ended, as its record keeps it (AFK-11277): the outcome, and the gates that refused it. */
const ended = async (w: World) => (await db.verifyAsksOf(w.todo.id)).map((a) => (a.refusedBy.length ? `${a.outcome}: ${a.refusedBy.join(", ")}` : a.outcome));

describe("a subject's ref, before the round (AFK-3174)", () => {
  it("refuses a subject without its ref where main declares the rule, naming the commit, and opens the round once it's reworded", async () => {
    const w = await world({ ".afk/commits.yaml": "subject_ref: end\n" });
    const sha = pushChange(w, "The a file says a");
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toContain(`${sha}: "The a file says a"`);
    expect(refused).toContain(`doesn't end with the todo's ref, as main's .afk/commits.yaml asks`);
    expect(refused).toContain(`\` (${w.todo.ref})\``);
    expect(refused).toContain("No Verify was asked for.");
    expect(await rounds(w)).toBe(0);

    // The ref at the front isn't the end.
    pushChange(w, `${w.todo.ref}: The a file says a`, { amend: true });
    expect(await ask(w)).toMatch(/doesn't end with the todo's ref/);
    expect(await rounds(w)).toBe(0);

    pushChange(w, `The a file says a (${w.todo.ref})`, { amend: true });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification).toMatchObject({ round: 1, state: "queued" });
    expect(await ended(w)).toEqual(["refused: subject_ref", "refused: subject_ref", "opened"]);
  });

  it("opens the round on a repo whose main doesn't declare it, or declares something else", async () => {
    const w = await world();
    pushChange(w, "The a file says a");
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);

    const other = await world({ ".afk/commits.yaml": "subject_ref: start\n" });
    pushChange(other, "The a file says a");
    expect(typeof (await ask(other))).not.toBe("string");
  });

  it("reads main's declaration, never the branch's", async () => {
    const w = await world();
    mkdirSync(path.join(w.work, ".afk"), { recursive: true });
    writeFileSync(path.join(w.work, ".afk/commits.yaml"), "subject_ref: end\n");
    pushChange(w, "The a file says a");
    expect(typeof (await ask(w))).not.toBe("string");
  });

  it("counts a body run on from the subject as git's %s does, against the cap", async () => {
    const w = await world();
    pushChange(w, `The a file says a (AFK-1)\n${"and a body run on with no blank line ".repeat(3)}`);
    expect(await ask(w)).toMatch(/carries a subject over 72 characters/);
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: subject_length"] });
  });
});

describe("a public repo's guard, before the round (AFK-3174)", () => {
  async function published() {
    const w = await world();
    await db.updateProductRepo(w.product.id, "app", { public: true });
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await db.createClient(`Globex ${tag}`);
    await db.createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    return { ...w, tag };
  }

  it("refuses a branch whose change names another client, saying where and never the name, with no round", async () => {
    const w = await published();
    pushChange(w, "The a file cites a deck", { text: `// as hydra-portal-${w.tag}'s deck showed\n` });
    const refused = await ask(w);
    expect(refused).toMatch(/^app is public, so its code reaches people outside its client, and what it adds names another client at a\.txt:1: another client's product name or slug/);
    expect(refused).toContain("No Verify was asked for.");
    expect(refused).not.toContain(w.tag);
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: public_guard"] });
  });

  it("refuses one whose message names another client, and opens the round on a neutral change", async () => {
    const w = await published();
    pushChange(w, `The a file follows Hydra Portal ${w.tag}`);
    expect(await ask(w)).toMatch(/names another client at the message of commit [0-9a-f]{12}:1/);
    expect(await rounds(w)).toBe(0);

    pushChange(w, "The a file follows the fixture", { amend: true });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
  });
});

describe("a private repo's value a public repo already holds, before the round (AFK-14153)", () => {
  /** A private `app` beside a public `site` whose main holds a fixture host and a GUID. */
  async function beside() {
    const w = await world({ "hub/old.env": "SUB=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n" });
    const site = await db.createProductRepo(w.product.id, "site");
    await db.updateProductRepo(w.product.id, "site", { public: true });
    initRepo(site.localPath);
    commitFiles(site.localPath, { "src/door.ts": "export const door = 'https://door.fixture.test/';\n", "notes.md": "sub 0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n" }, "init");
    return { ...w, product: (await db.getProduct(w.product.id))!, site };
  }

  it("refuses a branch adding a value the public repo's main holds, naming its place there and never the value, with no round", async () => {
    const w = await beside();
    pushFiles(w, "The hub's zone is named", { "hub/hub.env": "ZONE=door.fixture.test\n" });
    const refused = await ask(w);
    expect(refused).toEqual(expect.stringMatching(/^What this landing adds to app carries a value that site, a public repo of this product, already holds on main[^]*site's src\/door\.ts:1: a hostname from app[^]*No Verify was asked for\./));
    expect(refused).not.toContain("door.fixture");
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: public_guard"] });

    // Once site's main publishes it on purpose, the same branch opens its round.
    commitFiles(w.site.localPath, { ".afk/published": "door.fixture.test\n" }, "Publish the door");
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
  });

  it("opens the round on a value the private main already holds, on one no public main holds, and on one only a file past 1 MiB adds", async () => {
    const w = await beside();
    // A file past MAX_PRIVATE_FILE is no file the guard harvests, so what it adds never meets the public repo.
    pushFiles(w, "The subscription is named again, and a pool", {
      "hub/new.env": "SUB=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\nPOOL=https://pool.fixture.test/\n",
      "data/big.env": `ZONE=door.fixture.test\n${"# pad\n".repeat(200_000)}`,
    });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
  });
});

describe("a subject written as a command, before the round (AFK-4572)", () => {
  const declared = { ".afk/commits.yaml": "subject_ref: end\nsubject_form: statement\n" };

  it("refuses a subject the reading calls a command, naming the commit, and opens the round once it's a statement", async () => {
    const w = await world(declared);
    const sha = pushChange(w, `Make the a file say a (${w.todo.ref})`);
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toContain(`${sha}: "Make the a file say a (${w.todo.ref})"`);
    expect(refused).toContain("written as a command, as main's .afk/commits.yaml declares");
    expect(refused).toContain("No Verify was asked for.");
    expect(refused).toContain("git commit --amend");
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: subject_form"] });

    pushChange(w, `The a file says a (${w.todo.ref})`, { amend: true });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification).toMatchObject({ round: 1, state: "queued" });
  });

  it("refuses nothing where the reading's call fails", async () => {
    const w = await world(declared);
    pushChange(w, `Fail to read the a file (${w.todo.ref})`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
  });

  it("reads no subject where main doesn't declare the form, or declares it only on the branch", async () => {
    const before = turns.prompts.length;
    const w = await world({ ".afk/commits.yaml": "subject_ref: end\n" });
    mkdirSync(path.join(w.work, ".afk"), { recursive: true });
    writeFileSync(path.join(w.work, ".afk/commits.yaml"), "subject_ref: end\nsubject_form: statement\n");
    pushChange(w, `Make the a file say a (${w.todo.ref})`);
    expect(typeof (await ask(w))).not.toBe("string");
    expect(turns.prompts.length).toBe(before);
  });

  it("names every command on the branch beside the other refusals, in one answer", async () => {
    const w = await world(declared);
    pushChange(w, "Make the a file say a");
    pushChange(w, `Make the a file say b (${w.todo.ref})`, { text: "b\n" });
    const refused = await ask(w);
    expect(refused).toMatch(/doesn't end with the todo's ref/);
    expect(refused).toMatch(/2 commits on this branch have subjects written as a command/);
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: subject_ref, subject_form"] });
  });
});

describe("gitleaks over the branch, before the round (AFK-3541)", () => {
  readRuns();
  // Built at run time, so no file of afk's carries it.
  const fake = () => ["KEY", "=", "LEAK", "ME"].join("");

  it("refuses a branch that adds a secret, on a repo that isn't public, naming the file in the lander's words, with no round", async () => {
    const w = await world();
    const sha = pushFiles(w, "The app reads its key", { "config.env": `${fake()}\n` });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toMatch(/^gitleaks found a secret in a file one of this branch's commits adds or changes/);
    expect(refused).toContain("No Verify was asked for.");
    expect(refused).toContain("rewrite the branch so no commit carries it");
    expect(refused).toContain(`File: ${sha.slice(0, 12)}/config.env`);
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: secrets"] });
  });

  it("refuses one a later commit takes out again, and one in a commit's message", async () => {
    const w = await world();
    pushFiles(w, "The app reads its key", { "config.env": `${fake()}\n` });
    pushFiles(w, "The key goes again", { "config.env": "KEY=\n" });
    expect(await ask(w)).toMatch(/^gitleaks found a secret/);

    const m = await world();
    pushFiles(m, `The key rotates\n\nThe old one was ${fake()}`, { "a.txt": "one\n" });
    expect(await ask(m)).toMatch(/^gitleaks found a secret/);
    expect(place.scans.at(-1)!.files.some((f) => f.endsWith(".message"))).toBe(true);
    expect(await rounds(m)).toBe(0);
  });

  it("counts no gitleaks:allow the branch adds, and passes a fake main's .gitleaks.toml allows at main's head", async () => {
    const w = await world();
    pushFiles(w, "A fake key for a test", { "fixture.env": `${fake()} # gitleaks:allow\n` });
    expect(await ask(w)).toMatch(/^gitleaks found a secret/);
    expect(place.scans.at(-1)!.run).toContain("--ignore-gitleaks-allow");

    // Main allows the path only after the branch left it: main's head's config is the one read, not the base's.
    const a = await world();
    pushFiles(a, "A fake key for a test", { "fixture.env": `${fake()}\n` });
    writeFileSync(path.join(a.product.repos[0].localPath, ".gitleaks.toml"), "[allowlist]\npaths = ['fixture.env']\n");
    git(a.product.repos[0].localPath, "add", "-A");
    git(a.product.repos[0].localPath, ...AUTHOR, "commit", "-qm", "Allow the fixture's fake");
    const asked = await ask(a);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBeUndefined();
  });

  it("refuses a fake main's .gitleaks.toml allows on a public repo where its line lacks gitleaks:allow, as the publication would, and opens the round once it has it (AFK-14153)", async () => {
    const w = await world({ ".gitleaks.toml": "[allowlist]\npaths = ['fixture.env']\n" });
    await db.updateProductRepo(w.product.id, "app", { public: true });
    const sha = pushFiles(w, "A fake key for a test", { "fixture.env": `${fake()}\n` });
    const refused = await ask(w);
    expect(refused).toEqual(expect.stringMatching(new RegExp(`^gitleaks, reading what this branch's commits add as the publication of main reads it[^]*unless its line also ends in \`gitleaks:allow\`[^]*File: ${sha.slice(0, 12)}/fixture\\.env`)));
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: secrets"] });

    pushFiles(w, "The fake key is marked", { "fixture.env": `${fake()} # gitleaks:allow\n` });
    expect(await ask(w)).toMatch(/^gitleaks, reading what this branch's commits add as the publication/);
    git(w.work, "reset", "-q", "--soft", "HEAD~2");
    git(w.work, ...AUTHOR, "commit", "-q", "-m", "A marked fake key for a test");
    git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);

    // The same unmarked fake on a repo that isn't public: nothing publishes it, so main's config is all that is read.
    const p = await world({ ".gitleaks.toml": "[allowlist]\npaths = ['fixture.env']\n" });
    pushFiles(p, "A fake key for a test", { "fixture.env": `${fake()}\n` });
    const opened = await ask(p);
    if (typeof opened === "string") throw new Error(opened);
    expect(place.scans.at(-1)!.run).not.toContain(PUBLICATION_READING_FOUND);
  });

  it("joins a finding with the code-health reading's refusal in one answer", async () => {
    const w = await world({ "a.ts": "export function a(x: number) {\n  return x;\n}\n" });
    await docs.createDoc({ productId: w.product.id, roleJob: "tech_lead" }, "Verification standard", "# Verification standard\n\n## Code health\n\nAdopted from afk's starter version 1.\n");
    const branchy = `export function a(x: number) {\n${Array.from({ length: 12 }, (_, i) => `  if (x === ${i}) x++;`).join("\n")}\n  return x;\n}\n`;
    pushFiles(w, "The app reads its key", { "config.env": `${fake()}\n`, "a.ts": branchy });
    const refused = await ask(w);
    expect(refused).toMatch(/gitleaks found a secret/);
    expect(await ended(w)).toEqual(["refused: secrets, code_health"]);
  });

  it("opens the round with a notice where the scan stops, can't be placed, or outlasts its bound", async () => {
    const w = await world();
    pushFiles(w, "The scan stops", { "a.txt": "STOPME\n" });
    const stopped = await ask(w);
    if (typeof stopped === "string") throw new Error(stopped);
    expect(stopped.verification.round).toBe(1);
    expect(stopped.notice).toMatch(/^gitleaks over your branch stopped with exit 1 before it finished, so this round opened unscanned\. The lander scans your landing all the same/);

    const d = await world();
    pushFiles(d, "Nowhere to scan", { "a.txt": "a\n" });
    place.down = true;
    onTestFinished(() => void (place.down = false));
    const down = await ask(d);
    if (typeof down === "string") throw new Error(down);
    expect(down.notice).toMatch(/^gitleaks over your branch couldn't run: the cell agent didn't answer, so this round opened unscanned/);
  });

  it("opens the round with a notice once the scan outlasts its bound", async () => {
    const h = await world();
    pushFiles(h, "The scan hangs", { "a.txt": "a\n" });
    const started = new Promise<void>((resolve) => (place.hang = resolve));
    onTestFinished(() => void (place.hang = null));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const pending = ask(h);
    await started;
    place.stopped = [];
    await vi.advanceTimersByTimeAsync(SCAN_BEFORE_ROUND_MS);
    const hung = await pending;
    if (typeof hung === "string") throw new Error(hung);
    expect(hung.verification.round).toBe(1);
    expect(hung.notice).toMatch(/^gitleaks over your branch gave no answer within 2 minutes/);
    expect(place.stopped).toEqual(["scan evicting no Do: past its bound before the round"]);
  });

  it("scans nothing on a dev server, which lands nothing", async () => {
    const w = await world();
    pushFiles(w, "The app reads its key", { "config.env": `${fake()}\n` });
    const was = place.scans.length;
    place.none = true;
    onTestFinished(() => void (place.none = false));
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
    expect(place.scans.length).toBe(was);
  });

  it("opens the round on a clean branch with no notice", async () => {
    const w = await world();
    pushFiles(w, "The a file says a", { "a.txt": "a\n" });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
  });
});

describe("document lines that run ahead of the hub, before the round (AFK-10308)", () => {
  /** afk's own repo on a hub that runs `running`, the world's product being afk's own. */
  async function onAHub(running: (w: World) => string = (w) => git(w.bare, "rev-parse", "main")) {
    const w = await world({}, "afk");
    const was = { hub: process.env.AFK_HUB, platform: process.env.AFK_HISTORY_PLATFORM, version: process.env.NEXT_PUBLIC_AFK_VERSION };
    process.env.AFK_HUB = "1";
    process.env.AFK_HISTORY_PLATFORM = w.product.slug!;
    onTestFinished(() => {
      for (const [k, v] of [["AFK_HUB", was.hub], ["AFK_HISTORY_PLATFORM", was.platform], ["NEXT_PUBLIC_AFK_VERSION", was.version]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const set = () => void (process.env.NEXT_PUBLIC_AFK_VERSION = running(w));
    set();
    return { ...w, set };
  }

  it("refuses a sentence stating what the change makes afk do, naming the document, and opens the round once it's reworded", async () => {
    const w = await onAHub();
    const doc = await docs.createDoc({ productId: w.product.id }, "Routes", "# Routes\n\nA question goes to its filer first.\n", "", null);
    await docs.updateDoc(doc.id, { content: "# Routes\n\nA question goes to its filer first.\nA route never closes a loop.\n" }, w.doSession.id);
    pushChange(w, `Routes skip an asker already waiting on (${w.todo.ref})`);
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toContain(`in *Routes* (doc ${doc.id}): "A route never closes a loop."`);
    expect(refused).toContain("No Verify was asked for.");
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: documents_ahead"] });
    const asked = turns.prompts.at(-1)!;
    expect(asked).toContain(`<commit>\nRoutes skip an asker already waiting on (${w.todo.ref})\n</commit>`);
    expect(asked).toContain("<paths>\na.txt\n</paths>");
    // A line the Do didn't add is shown only as the context that ties it, never as a passage. The two lines are one
    // paragraph, so the context shows the paragraph's other sentence with … where the added one stands (AFK-14011).
    expect(asked).toContain("<context>\n# Routes\n\nA question goes to its filer first. …\n</context>\n<added>\nA route never closes a loop.\n</added>");

    await docs.updateDoc(doc.id, { content: "# Routes\n\nA question goes to its filer first.\nFrom the `hub` delivery that carries this change, a route never closes a loop.\n" }, w.doSession.id);
    const opened = await ask(w);
    if (typeof opened === "string") throw new Error(opened);
    expect(opened.verification).toMatchObject({ round: 1, state: "queued" });
  });

  it("refuses a document line ahead of the hub on an ask whose change already passed, before any pod (AFK-14100)", async () => {
    const w = await onAHub();
    pushChange(w, `Routes skip an asker already waiting on (${w.todo.ref})`);
    const opened = await ask(w);
    if (typeof opened === "string") throw new Error(opened);
    await db.endVerification(opened.verification.id, "passed", [], null);
    const doc = await docs.createDoc({ productId: w.product.id }, "Routes", "# Routes\n\nA question goes to its filer first.\n", "", null);
    await docs.updateDoc(doc.id, { content: "# Routes\n\nA question goes to its filer first.\nA route never closes a loop.\n" }, w.doSession.id);
    const refused = await ask(w);
    expect(refused).toContain(`in *Routes* (doc ${doc.id}): "A route never closes a loop."`);
    expect(await ended(w)).toEqual(["opened", "refused: documents_ahead"]);
  });

  it("reads nothing where the hub's commit carries the branch, off a hub, or on another repo", async () => {
    const carried = await onAHub((w) => git(w.work, "rev-parse", "HEAD"));
    await docs.createDoc({ productId: carried.product.id }, "Routes", "A route never closes a loop.\n", "", carried.doSession.id);
    pushChange(carried, `Routes skip an asker already waiting on (${carried.todo.ref})`);
    carried.set();
    const before = turns.prompts.length;
    expect(typeof (await ask(carried))).not.toBe("string");
    expect(turns.prompts.length).toBe(before);

    const off = await onAHub();
    await docs.createDoc({ productId: off.product.id }, "Routes", "A route never closes a loop.\n", "", off.doSession.id);
    pushChange(off, `Routes skip an asker already waiting on (${off.todo.ref})`);
    delete process.env.AFK_HUB;
    expect(typeof (await ask(off))).not.toBe("string");
    expect(turns.prompts.length).toBe(before);

    const app = await world();
    await docs.createDoc({ productId: app.product.id }, "Routes", "A route never closes a loop.\n", "", app.doSession.id);
    process.env.AFK_HUB = "1";
    process.env.AFK_HISTORY_PLATFORM = app.product.slug!;
    pushChange(app, `Routes skip an asker already waiting on (${app.todo.ref})`);
    expect(typeof (await ask(app))).not.toBe("string");
    expect(turns.prompts.length).toBe(before);
  });

  it("refuses nothing where the reading fails, or where the todo's sessions added no line", async () => {
    const w = await onAHub();
    await docs.createDoc({ productId: w.product.id }, "Routes", "A route never closes a loop.\nFail the reading.\n", "", w.doSession.id);
    pushChange(w, `Routes skip an asker already waiting on (${w.todo.ref})`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);

    const bare = await onAHub();
    pushChange(bare, `The a file says a (${bare.todo.ref})`);
    const before = turns.prompts.length;
    expect(typeof (await ask(bare))).not.toBe("string");
    expect(turns.prompts.length).toBe(before);
  });
});

describe("documents naming what the branch removes, before the round (AFK-12959)", () => {
  const MAIN = {
    "src/lib/old-thing.ts": "export function oldThingReader() {\n  return 1;\n}\n",
    "src/lib/keep.ts": "export const KEPT_LIMIT = 3;\nexport function readOldStamp() {\n  return KEPT_LIMIT;\n}\nexport function listDocs() {\n  return [];\n}\n",
    "src/lib/bar.ts": "export const barWidth = 2;\n",
  };

  /** Remove `removed` and write `files` in one commit, pushed as the Do's branch. */
  function pushRemoval(w: World, message: string, removed: string[], files: Record<string, string> = {}): void {
    for (const f of removed) git(w.work, "rm", "-q", f);
    pushFiles(w, message, files);
  }

  const opened = async (w: World) => {
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    return asked;
  };

  it("names each product and client document that still names a deleted file, with its id and line", async () => {
    const w = await world(MAIN);
    const tree = await docs.createDoc({ productId: w.product.id }, "Readers", "# Readers\n\nThe reader lives in `src/lib/old-thing.ts`.\n", "");
    const client = await docs.createDoc({ clientId: w.product.clientId }, "Client notes", "Our notes cite old-thing.ts once.\n", "");
    pushRemoval(w, "The old reader is gone", ["src/lib/old-thing.ts"]);
    const asked = await opened(w);
    expect(asked.notice).toContain("These store documents still name a path or an identifier your branch removes.");
    expect(asked.notice).toContain(`- *Readers* (doc ${tree.id}) names \`old-thing.ts\`: "The reader lives in \`src/lib/old-thing.ts\`."`);
    expect(asked.notice).toContain(`- *Client notes* (doc ${client.id}) names \`old-thing.ts\`: "Our notes cite old-thing.ts once."`);
  });

  it("names them again to an ask that parks on its live round, which starts no pod (AFK-14100)", async () => {
    const w = await world(MAIN);
    const tree = await docs.createDoc({ productId: w.product.id }, "Readers", "# Readers\n\nThe reader lives in `src/lib/old-thing.ts`.\n", "");
    pushRemoval(w, "The old reader is gone", ["src/lib/old-thing.ts"]);
    const first = await opened(w);
    const live = await opened(w);
    expect({ round: live.verification.id, ended: await ended(w) }).toEqual({ round: first.verification.id, ended: ["opened", "live"] });
    expect(live.notice).toContain(`- *Readers* (doc ${tree.id}) names \`old-thing.ts\``);
  });

  it("names a document naming an identifier gone from the tree, though the store's copy at the head still names it", async () => {
    const w = await world({ ...MAIN, "docs/store/readers.md": "readOldStamp reads the stamp.\n" });
    const doc = await docs.createDoc({ productId: w.product.id }, "Stamps", "Call readOldStamp() for the stamp.\nKEPT_LIMIT caps it.\n", "");
    pushRemoval(w, "The stamp reader is gone", [], { "src/lib/keep.ts": "export const KEPT_LIMIT = 3;\nexport function listDocs() {\n  return [];\n}\n" });
    const asked = await opened(w);
    expect(asked.notice).toContain(`- *Stamps* (doc ${doc.id}) names \`readOldStamp\`: "Call readOldStamp() for the stamp."`);
    // KEPT_LIMIT is still exported at the head, so its line isn't listed.
    expect(asked.notice).not.toContain("KEPT_LIMIT caps it");
  });

  it("names a document naming a deleted root file by its whole path where a nested file of that name stays", async () => {
    const w = await world({ ...MAIN, Dockerfile: "FROM a\n", ".devcontainer/Dockerfile": "FROM b\n" });
    const root = await docs.createDoc({ productId: w.product.id }, "Images", "The Dockerfile builds the image.\n", "");
    await docs.createDoc({ productId: w.product.id }, "Dev container", "Its image is .devcontainer/Dockerfile.\n", "");
    pushRemoval(w, "The root Dockerfile is gone", ["Dockerfile"]);
    const asked = await opened(w);
    expect(asked.notice).toContain(`- *Images* (doc ${root.id}) names \`Dockerfile\`: "The Dockerfile builds the image."`);
    expect(asked.notice).not.toContain("Dev container");
  });

  it("searches only the first NAMES_SEARCHED names, and lists the rest, past NOTICE_LINES as a count", async () => {
    const gone = Array.from({ length: NAMES_SEARCHED + NOTICE_LINES + 2 }, (_, i) => `gone/gone-${String(i).padStart(2, "0")}.ts`);
    const w = await world({ ...MAIN, ...Object.fromEntries(gone.map((f) => [f, "x\n"])) });
    const first = await docs.createDoc({ productId: w.product.id }, "First", `The first lives in ${gone[0]}.\n`, "");
    await docs.createDoc({ productId: w.product.id }, "Late", `The late one lives in ${gone[NAMES_SEARCHED]}.\n`, "");
    pushRemoval(w, "The gone files are gone", gone);
    const asked = await opened(w);
    expect(asked.notice).toContain(`- *First* (doc ${first.id}) names \`gone-00.ts\``);
    expect(asked.notice).not.toContain("*Late*");
    const unsearched = gone.slice(NAMES_SEARCHED).map((f) => path.basename(f));
    expect(asked.notice).toContain(`Your branch removes ${unsearched.length} more names than afk searches the store for (${NAMES_SEARCHED}): search_docs each yourself: ${unsearched.slice(0, NOTICE_LINES).map((n) => `\`${n}\``).join(", ")} and 2 more.`);
  });

  it("gives no notice where the branch removes nothing a document names, nor for a longer name holding a removed one", async () => {
    const w = await world(MAIN);
    await docs.createDoc({ productId: w.product.id }, "Lists", "listDocsFor lists them, sized by foobar.ts and bar.tsx, and we verify docs.\n", "");
    pushRemoval(w, "The bar file and listDocs are gone", ["src/lib/bar.ts"], { "src/lib/keep.ts": "export const KEPT_LIMIT = 3;\nexport function readOldStamp() {\n  return KEPT_LIMIT;\n}\n" });
    const asked = await opened(w);
    expect(asked.notice).toBeUndefined();

    const nothing = await world(MAIN);
    await docs.createDoc({ productId: nothing.product.id }, "Readers", "The reader lives in `src/lib/old-thing.ts`.\n", "");
    pushChange(nothing, "The a file says a");
    expect((await opened(nothing)).notice).toBeUndefined();
  });

  it("opens the round with no notice where the store's read fails", async () => {
    const w = await world(MAIN);
    await docs.createDoc({ productId: w.product.id }, "Readers", "The reader lives in `src/lib/old-thing.ts`.\n", "");
    pushRemoval(w, "The old reader is gone", ["src/lib/old-thing.ts"]);
    docsRead.namingDown = true;
    onTestFinished(() => void (docsRead.namingDown = false));
    expect((await opened(w)).notice).toBeUndefined();
  });
});

describe("the gates that need no pod, before any pod starts (AFK-14079)", () => {
  readRuns();

  it("starts no scan or code-health pod, and records no run of either, where the criteria map refuses the ask; then starts both once it fits", async () => {
    const w = await world();
    await db.setTodoAcceptance(null, w.todo.id, "1. The a file says a.\n2. It says nothing else.");
    const head = pushFiles(w, "The a function says a", { "a.ts": "export function a() {\n  return \"a\";\n}\n" });
    const before = [place.scans.length, place.reads];
    const refused = await ask(w);
    expect(refused).toMatch(new RegExp(`^${w.todo.ref}'s acceptance criteria are numbered \\(1, 2\\)`));
    expect({ pods: [place.scans.length, place.reads], run: await db.branchCheckRunAt(w.product.id, "app", "code-health", head), ended: await ended(w) }).toEqual({ pods: before, run: null, ended: ["refused: criteria"] });

    const criteria = [1, 2].map((n) => ({ n, shownBy: `a.test.ts: case ${n}`, atBase: "failed: no a.txt at the base" }));
    const asked = await askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: w.repoName, branch: "a", proof: "p", criteria }, runs.scan, runs.health);
    if (typeof asked === "string") throw new Error(asked);
    expect([place.scans.length, place.reads]).toEqual([before[0] + 1, before[1] + 1]);
    expect(await db.branchCheckRunAt(w.product.id, "app", "code-health", head)).toMatchObject({ sha: head });
  });

  it("starts no pod where a subject refuses the ask, and names that refusal alone", async () => {
    const w = await world({ ".afk/commits.yaml": "subject_ref: end\n" });
    pushFiles(w, "The app reads its key", { "config.env": `${["KEY", "=", "LEAK", "ME"].join("")}\n` });
    const before = [place.scans.length, place.reads];
    const refused = await ask(w);
    const said = String(refused);
    expect({ ref: said.includes("doesn't end with the todo's ref"), gitleaks: said.includes("gitleaks"), pods: [place.scans.length, place.reads], ended: await ended(w) }).toEqual({ ref: true, gitleaks: false, pods: before, ended: ["refused: subject_ref"] });
  });
});

describe("an ask whose change already passed, or whose round is live, starts no pod (AFK-14100)", () => {
  readRuns();
  /** The test-time run's stand-in, counting each start, as a pod would start for it. */
  const timed = { starts: 0 };
  const tests: TestTimesScan = async () => {
    timed.starts++;
    return null;
  };
  const askTimed = async (w: World) => askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: w.repoName, branch: "a", proof: "p" }, runs.scan, runs.health, tests);
  /** What every pod gate has started and recorded so far: the scans, the reports read (the code-health and eval-cases pods), the test-time starts, and the code-health run at the head. */
  const pods = async (w: World, head: string) => ({ scans: place.scans.length, reads: place.reads, tests: timed.starts, run: await db.branchCheckRunAt(w.product.id, "app", "code-health", head) });

  it("answers passed_already where the change already passed, starting no pod and recording no run", async () => {
    const w = await world();
    const head = pushFiles(w, "The a function says a", { "a.ts": "export function a() {\n  return \"a\";\n}\n" });
    const opened = await askTimed(w);
    if (typeof opened === "string") throw new Error(opened);
    await db.endVerification(opened.verification.id, "passed", [], null);
    const before = await pods(w, head);
    expect(before.tests).toBeGreaterThan(0);
    expect(await askTimed(w)).toMatch(/already passed this change in round 1/);
    expect({ pods: await pods(w, head), ended: await ended(w) }).toEqual({ pods: before, ended: ["opened", "passed_already"] });
  });

  it("parks an ask made while the round is live on that round, starting no pod and recording no run", async () => {
    const w = await world();
    const head = pushFiles(w, "The a function says a", { "a.ts": "export function a() {\n  return \"a\";\n}\n" });
    const opened = await askTimed(w);
    if (typeof opened === "string") throw new Error(opened);
    const before = await pods(w, head);
    const live = await askTimed(w);
    if (typeof live === "string") throw new Error(live);
    expect({ round: live.verification.id, wait: live.wait, rounds: await rounds(w) }).toEqual({ round: opened.verification.id, wait: opened.wait, rounds: 1 });
    expect({ pods: await pods(w, head), ended: await ended(w) }).toEqual({ pods: before, ended: ["opened", "live"] });
  });

  it("runs every pod gate as before where a round was sent back and the change moved on", async () => {
    const w = await world();
    pushFiles(w, "The a function says a", { "a.ts": "export function a() {\n  return \"a\";\n}\n" });
    const opened = await askTimed(w);
    if (typeof opened === "string") throw new Error(opened);
    await db.endVerification(opened.verification.id, "sent_back", [{ id: "F1", kind: "verification", severity: "major", rule: "1.1", where: "a.ts", why: "no proof", fix: "prove it" }], null);
    const before = await pods(w, "");
    const head = pushFiles(w, "The a function says b", { "a.ts": "export function a() {\n  return \"b\";\n}\n" });
    const next = await askTimed(w);
    if (typeof next === "string") throw new Error(next);
    expect(next.verification.round).toBe(2);
    const after = await pods(w, head);
    expect([after.scans - before.scans, after.reads - before.reads, after.tests - before.tests, after.run?.sha]).toEqual([1, 1, 1, head]);
  });
});

describe("the code-health reading, beside the scan (AFK-10365)", () => {
  readRuns();
  const BASE = { "a.ts": "export function a(x: number) {\n  return x;\n}\n" };
  const BRANCHY = `export function a(x: number) {\n${Array.from({ length: 12 }, (_, i) => `  if (x === ${i}) x++;`).join("\n")}\n  return x;\n}\n`;

  it("records the reading over the branch at its head, which the round's brief carries, refusing nothing", async () => {
    const w = await world(BASE);
    const head = pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBeUndefined();
    const run = await db.branchCheckRunAt(w.product.id, "app", "code-health", head);
    expect(run).toMatchObject({ state: "passed", landingId: null, sha: head });
    expect(run!.output).toMatch(/^1 function and 1 file past a Code health limit, for the reviewers to weigh:\n/);
    expect(run!.output).toContain("`a.ts:1` `a`: complexity 1 → 13");
    // A branch's reading is no reading of main: it keeps no counts.
    expect((await db.checkReadingsOnMain(w.product.id)).filter((r) => r.check === "code-health")).toEqual([]);
    const brief = await briefOf(asked.verification);
    expect(brief!.findings.codeHealth).toBe(run!.output);
  });

  it("opens the round with a notice where the reading can't run, and the brief says it ended without an answer", async () => {
    const w = await world(BASE);
    pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    place.readDown = true;
    onTestFinished(() => void (place.readDown = false));
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBe("afk's code-health reading over your branch couldn't run: the cell agent didn't answer, so this round opened unread. The lander reads your landing all the same.");
    expect((await briefOf(asked.verification))!.findings.codeHealth).toBe("the reading gave no answer, so weigh the change's functions by eye: it couldn't run: the cell agent didn't answer");
  });

  it("opens the round with a notice once the reading outlasts the scan's bound", async () => {
    const w = await world(BASE);
    pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    const started = new Promise<void>((resolve) => (place.readHang = resolve));
    onTestFinished(() => void (place.readHang = null));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const { pending, scanned } = askScanned(w);
    await Promise.all([started, scanned]);
    place.stopped = [];
    await vi.advanceTimersByTimeAsync(SCAN_BEFORE_ROUND_MS);
    const hung = await pending;
    if (typeof hung === "string") throw new Error(hung);
    expect(hung.verification.round).toBe(1);
    expect(hung.notice).toBe("afk's code-health reading over your branch gave no answer within 2 minutes, so this round opened unread. The lander reads your landing all the same.");
    expect(place.stopped).toEqual(["reading evicting no Do: past its bound before the round"]);
  });

  it("refuses nothing on a product whose standard has no Code health section, or names no starter version in it", async () => {
    const bare = await world(BASE);
    pushFiles(bare, "The a function counts", { "a.ts": BRANCHY });
    expect(typeof (await ask(bare))).not.toBe("string");
    const unversioned = await world(BASE);
    await docs.createDoc({ productId: unversioned.product.id, roleJob: "tech_lead" }, "Verification standard", "# Verification standard\n\n## Code health\n\nNo version here.\n");
    pushFiles(unversioned, "The a function counts", { "a.ts": BRANCHY });
    expect(typeof (await ask(unversioned))).not.toBe("string");
  });

  it("reads nothing on a dev server", async () => {
    const w = await world(BASE);
    pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    const was = place.reads;
    place.none = true;
    onTestFinished(() => void (place.none = false));
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
    expect(place.reads).toBe(was);
  });
});

describe("an unexplained finding, before the round, where the standard has a Code health section (AFK-10366)", () => {
  readRuns();
  const BASE = { "a.ts": "export function a(x: number) {\n  return x;\n}\n" };
  const BRANCHY = `export function a(x: number) {\n${Array.from({ length: 12 }, (_, i) => `  if (x === ${i}) x++;`).join("\n")}\n  return x;\n}\n`;
  const SPLIT = `export function a(x: number) {\n  return low(high(x));\n}\n\nfunction low(x: number) {\n${Array.from({ length: 4 }, (_, i) => `  if (x === ${i}) x++;`).join("\n")}\n  return x;\n}\n\nfunction high(x: number) {\n${Array.from({ length: 4 }, (_, i) => `  if (x === ${i + 4}) x++;`).join("\n")}\n  return x;\n}\n`;
  const BODY = Array.from({ length: 12 }, (_, i) => `  const v${i} = items.reduce((sum, item) => sum + item.price * ${i}, rate);`).join("\n");
  const FIRST = `export function first(items, rate) {\n${BODY}\n  return rate;\n}\n`;
  const SECOND = `export function second(items, rate) {\n${BODY}\n  return rate;\n}\n`;

  /** A world whose product's Verification standard adopted Code health, as R6 writes it. */
  async function adopted(files: Record<string, string>) {
    const w = await world(files);
    await docs.createDoc({ productId: w.product.id, roleJob: "tech_lead" }, "Verification standard", "# Verification standard\n\n## Proof\n\nProve it.\n\n## Code health\n\nAdopted from afk's starter version 1.\n");
    return w;
  }

  it("refuses a function and a file no commit message explains, counting each kind and listing each in the plan's words, with no round; then opens one once the Do splits the function", async () => {
    const w = await adopted(BASE);
    const head = pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toBe(
      [
        `afk's code-health reading found 1 function and 1 file in this branch past a Code health limit that no commit body explains. No Verify was asked for. Split each function, or, where its shape is inherent, name it in a commit body with why, for your Verify to judge: a function by its file and name and the name of each limit it is past, in one paragraph or list item, a file by its path and the limit's name, a duplicated block by a path in its group and "duplicated lines". Push again and ask for your Verify again. The reading said:`,
        "`a.ts`: average complexity 1.0 → 13.0 (limit 3.9)",
        "`a.ts:1` `a`: complexity 1 → 13 (limit 8)",
      ].join("\n"),
    );
    expect({ rounds: await rounds(w), asks: await db.verifyAsksOf(w.todo.id) }).toMatchObject({ rounds: 0, asks: [{ outcome: "refused", refusedBy: ["code_health"], unexplained: { functions: 1, files: 1, duplicates: 0 }, headSha: head, repoName: "app", productId: w.product.id }] });
    // The reading is still recorded at the head the ask read.
    expect(await db.branchCheckRunAt(w.product.id, "app", "code-health", head)).toMatchObject({ state: "passed", landingId: null });
    pushFiles(w, "The a function splits in two", { "a.ts": SPLIT });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBeUndefined();
  });

  it("sends a function and a file a commit message explains to the Verify, opening the round", async () => {
    const w = await adopted(BASE);
    pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    git(w.work, ...AUTHOR, "commit", "-q", "--allow-empty", "-m", "a.ts's a is a table of twelve cases\n\na.ts's a stays past complexity, and its average complexity is the table's.");
    git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect((await briefOf(asked.verification))!.findings.codeHealth).toContain("`a.ts:1` `a`: complexity 1 → 13 (limit 8)");
  });

  it("refuses a duplicated block no commit message explains, and opens the round once one names a path in its group and its limit", async () => {
    const w = await adopted({ "a.ts": FIRST });
    pushFiles(w, "The second total joins the first", { "a.ts": FIRST + SECOND });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toMatch(/^afk's code-health reading found 1 duplicated block in this branch past a Code health limit that no commit body explains\. /);
    expect(refused).toMatch(/\n`a\.ts:1-\d+` repeats `a\.ts:16-\d+`, \d+ lines$/);
    expect(await rounds(w)).toBe(0);
    git(w.work, ...AUTHOR, "commit", "-q", "--allow-empty", "-m", "a.ts keeps its duplicated lines, two totals a generator writes");
    git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
  });

  it("refuses nothing for a file it couldn't read, and opens the round on a clean branch as before", async () => {
    const w = await adopted(BASE);
    pushFiles(w, "The notes gain a line", { "notes.cobol": "IDENTIFICATION DIVISION.\n", "a.ts": "export function a(x: number) {\n  return x + 1;\n}\n" });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBeUndefined();
  });

  it("joins the refusal with the other refusals in one answer", async () => {
    const w = await adopted(BASE);
    pushFiles(w, "The a function counts", { "a.ts": BRANCHY, "key.txt": "LEAKME\n" });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toContain("gitleaks found a secret");
    expect(refused).toContain("\n\nafk's code-health reading found 1 function and 1 file");
  });

  it("opens the round with the plan's notice where the reading can't run or outlasts the bound, and reads nothing on a dev server", async () => {
    const w = await adopted(BASE);
    pushFiles(w, "The a function counts", { "a.ts": BRANCHY });
    place.readDown = true;
    const down = await ask(w);
    place.readDown = false;
    if (typeof down === "string") throw new Error(down);
    expect(down.notice).toBe("afk's code-health reading over your branch couldn't run: the cell agent didn't answer, so this round opened unread. The lander reads your landing all the same.");

    const hung = await adopted(BASE);
    pushFiles(hung, "The a function counts", { "a.ts": BRANCHY });
    const started = new Promise<void>((resolve) => (place.readHang = resolve));
    onTestFinished(() => void (place.readHang = null));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const { pending, scanned } = askScanned(hung);
    await Promise.all([started, scanned]);
    await vi.advanceTimersByTimeAsync(SCAN_BEFORE_ROUND_MS);
    const late = await pending;
    if (typeof late === "string") throw new Error(late);
    expect(late.notice).toBe("afk's code-health reading over your branch gave no answer within 2 minutes, so this round opened unread. The lander reads your landing all the same.");
    vi.useRealTimers();
    place.readHang = null;

    const dev = await adopted(BASE);
    pushFiles(dev, "The a function counts", { "a.ts": BRANCHY });
    place.none = true;
    onTestFinished(() => void (place.none = false));
    const none = await ask(dev);
    if (typeof none === "string") throw new Error(none);
    expect(none.notice).toBeUndefined();
  });
});

describe("a rise in the calls a listed test file asserts, before the round (AFK-11532)", () => {
  const LIST = "| File | Minutes a landing | What breaks | Home |\n|---|---|---|---|\n| `a.test.ts` | 0.010 | calls (1) | *when touched* |\n";
  // The matchers' names are joined here, so this file asserts no more calls than it did.
  const [called, last] = ["toHaveBeen" + "CalledWith", "toHaveBeen" + "LastCalledWith"];
  const ONE = `it("a", () => {\n  expect(f).${called}(1);\n});\n`;
  const TWO = `${ONE}it("b", () => {\n  expect(f).${last}(2);\n});\n`;

  it("refuses a rise no commit message explains, naming the file, its row and both counts, then opens the round on one that does, and the brief shows the row", async () => {
    const w = await world({ "a.test.ts": ONE });
    await docs.createDoc({ productId: w.product.id }, "Test shape files list", LIST);
    pushFiles(w, "The a test reads b", { "a.test.ts": TWO });
    const refused = await ask(w);
    expect(refused).toMatch(/^This branch adds to the calls asserted in a file the Test shape files list names/);
    expect(refused).toContain('- `a.test.ts`, whose row reads "calls (1)" (home "*when touched*", 0.010 minutes a landing), asserts 1 call at the merge base and 2 at the head.');
    expect({ rounds: await rounds(w), ended: await ended(w) }).toEqual({ rounds: 0, ended: ["refused: test_shape"] });

    git(w.work, ...AUTHOR, "commit", "-q", "--amend", "-m", "The a test reads b\n\nThe call in a.test.ts is the request b sends, an outcome at the edge: calls asserted 1 to 2.");
    git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
    const head = git(w.work, "rev-parse", "--short", "HEAD");
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    const brief = await briefOf(asked.verification);
    expect(brief!.findings.testShape).toContain(`\`a.test.ts\`, whose row reads "calls (1)" (home "*when touched*", 0.010 minutes a landing), asserts 1 call at the merge base and 2 at the head, a rise commit ${head} explains as the Do's claim`);
  });

  it("reads the rows of each part whose title begins with the list's, and refuses a rise in a file only a part lists", async () => {
    const w = await world({ "a.test.ts": ONE });
    await docs.createDoc({ productId: w.product.id }, "Test shape files list", "The list's opening, its rows moved to a part.\n");
    await docs.createDoc({ productId: w.product.id }, "Test shape files list: part 2", LIST);
    pushFiles(w, "The a test reads b", { "a.test.ts": TWO });
    expect(await ask(w)).toContain('- `a.test.ts`, whose row reads "calls (1)"');
    expect(await ended(w)).toEqual(["refused: test_shape"]);
  });

  it("opens the round with a notice, refusing nothing, where the list can't be read", async () => {
    const w = await world({ "a.test.ts": ONE });
    await docs.createDoc({ productId: w.product.id }, "Test shape files list", LIST);
    pushFiles(w, "The a test reads b", { "a.test.ts": TWO });
    docsRead.down = true;
    onTestFinished(() => void (docsRead.down = false));
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toContain("The Test shape files list over your branch couldn't be read (the store didn't answer), so this round opened without its guard on asserted calls.");
    expect(await ended(w)).toEqual(["opened"]);
  });
});

describe("the record of how each ask ended before its round (AFK-11277)", () => {
  it("records an ask that opens a round once, with its product, todo, repo, head and time, and no gate or count", async () => {
    const w = await world();
    const head = pushFiles(w, "The a file says a", { "a.txt": "a\n" });
    const since = Date.now() - 1;
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    const [one, ...rest] = await db.verifyAsksOf(w.todo.id);
    expect(rest).toEqual([]);
    expect(one).toMatchObject({ productId: w.product.id, todoId: w.todo.id, repoName: "app", headSha: head, outcome: "opened", refusedBy: [], unexplained: null });
    expect(Date.parse(one.askedAt)).toBeGreaterThanOrEqual(since);
  });

  it("records an ask that passes every gate and opens no round by what kept it from opening", async () => {
    const w = await world();
    pushChange(w, "The a file says a");
    const disputing = async (finding: string) =>
      askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: w.repoName, branch: "a", proof: "p", disputes: [{ finding, why: "it holds" }] }, runs.scan, runs.health);
    await ask(w);
    // A round is under way: the ask parks on it.
    const live = await ask(w);
    if (typeof live === "string") throw new Error(live);
    expect(live.verification.round).toBe(1);
    const [first] = await db.verificationsOf(w.todo.id);
    await db.endVerification(first.id, "sent_back", [{ id: "F1", kind: "verification", severity: "major", rule: "1.1", where: "a.txt", why: "no proof", fix: "prove it" }], null);
    expect(await disputing("F9")).toMatch(/round 1 raised no finding F9/);
    pushChange(w, "The a file says b", { text: "b\n" });
    const second = await ask(w);
    if (typeof second === "string") throw new Error(second);
    await db.endVerification(second.verification.id, "passed", [], null);
    expect(await ask(w)).toMatch(/already passed this change in round 2/);
    expect(await ended(w)).toEqual(["opened", "live", "unknown_finding", "opened", "passed_already"]);
  });

  it("records an ask stopped at a finding's cap as capped, and one whose ruling doesn't hold as ruling_refused", async () => {
    const w = await world();
    pushChange(w, "The a file says a");
    const F1 = { id: "F1", kind: "verification", severity: "major", rule: "1.1", where: "a.txt", why: "no proof", fix: "prove it" } as const;
    const sendBack = async () => {
      const asked = await ask(w);
      if (typeof asked === "string") throw new Error(asked);
      await db.endVerification(asked.verification.id, "sent_back", [F1], null);
    };
    await sendBack();
    const ruling = await askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: w.repoName, branch: "a", proof: "p", rulings: [{ finding: "F1", question: "Does F1 hold?" }] }, runs.scan, runs.health);
    expect(ruling).toMatch(/F1 hasn't been argued twice/);
    await sendBack();
    await sendBack();
    expect(await ask(w)).toMatch(/Ask it up the questions chain/);
    expect(await ended(w)).toEqual(["opened", "ruling_refused", "opened", "opened", "capped"]);
  });

  it("records an ask refused because main can't be read as refused by main unread", async () => {
    const w = await world();
    const head = pushChange(w, "The a file says a");
    unread.main = true;
    onTestFinished(() => void (unread.main = false));
    expect(await ask(w)).toMatch(/main/);
    expect(await ended(w)).toEqual(["refused: main_unread"]);
    expect((await db.verifyAsksOf(w.todo.id))[0].headSha.startsWith(head)).toBe(true);
  });

  it("records nothing for an ask that never reaches the gates", async () => {
    const w = await world();
    expect(await ask(w)).toMatch(/there is no branch/);
    expect(await ended(w)).toEqual([]);
  });
});

describe("the doc anchors check, before the round (AFK-12957)", () => {
  /** Main's two functions, each under the comment that describes it, beside a stand-in for the script that turns the check on. */
  const MAIN = {
    "scripts/doc-anchors.mts": "// The doc anchors check stands here.\n",
    "src/count.ts": "/** Adds one. */\nexport function inc(n: number) {\n  return n + 1;\n}\n\n/** Doubles it. */\nexport function dbl(n: number) {\n  return n * 2;\n}\n",
  };
  /** A constant put between `inc` and its comment: the comment moved. */
  const MOVED = "/** Adds one. */\nexport const ZERO = 0;\nexport function inc(n: number) {\n  return n + 1;\n}\n\n/** Doubles it. */\nexport function dbl(n: number) {\n  return n * 2;\n}\n";
  /** A second comment put on `dbl`: two stacked. */
  const STACKED = "/** Adds one. */\nexport function inc(n: number) {\n  return n + 1;\n}\n\n/** Doubles it. */\n/** Twice n. */\nexport function dbl(n: number) {\n  return n * 2;\n}\n";
  /** The constant with a comment of its own, below `inc`: every comment where it was. */
  const CLEAN = "/** Adds one. */\nexport function inc(n: number) {\n  return n + 1;\n}\n\n/** Nothing. */\nexport const ZERO = 0;\n\n/** Doubles it. */\nexport function dbl(n: number) {\n  return n * 2;\n}\n";

  it("refuses a branch that leaves a comment above a declaration it doesn't describe, naming the fault, and opens the round once it's put right", async () => {
    const w = await world(MAIN);
    pushFiles(w, "The count has a zero", { "src/count.ts": MOVED });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toMatch(/^The doc anchors check \(`scripts\/doc-anchors\.mts`, which main holds, so the hub ran its own copy of the reading\) lists a doc comment your branch left above a declaration it doesn't describe/);
    expect(refused).toContain("No Verify was asked for.");
    expect(refused).toContain('moved: src/count.ts:1: the comment that described `inc` at the base ("Adds one. */") sits above `ZERO` (line 2), and `inc` is still here');
    expect(refused).toContain("1 to put right");
    expect(await rounds(w)).toBe(0);

    pushFiles(w, "The count's doubling has a second comment", { "src/count.ts": STACKED });
    expect(await ask(w)).toContain("stacked: src/count.ts:6: two doc comments sit above `dbl` (line 8), at lines 6 and 7");
    expect(await rounds(w)).toBe(0);

    pushFiles(w, "The count's comments sit where they were", { "src/count.ts": CLEAN });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice ?? "").not.toMatch(/doc anchors/);
    expect(await ended(w)).toEqual(["refused: doc_anchors", "refused: doc_anchors", "opened"]);
  });

  it("reads nothing where main lacks the script, whatever the branch leaves", async () => {
    const w = await world({ "src/count.ts": MAIN["src/count.ts"] });
    pushFiles(w, "The count has a zero", { "src/count.ts": MOVED, "scripts/doc-anchors.mts": MAIN["scripts/doc-anchors.mts"] });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice ?? "").not.toMatch(/doc anchors/);
  });

  it("opens the round with a notice where its worker fails or outlasts its bound", async () => {
    const dir = path.join(sandbox.home, "anchor-workers");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "throws.mjs"), 'throw new Error("the parser broke");\n');
    writeFileSync(path.join(dir, "hangs.mjs"), "setInterval(() => {}, 1000);\n");
    onTestFinished(() => void Object.assign(anchorsRun, { bound: null, worker: null }));

    anchorsRun.worker = path.join(dir, "throws.mjs");
    const failed = await world(MAIN);
    pushFiles(failed, "The count has a zero", { "src/count.ts": MOVED });
    const broke = await ask(failed);
    if (typeof broke === "string") throw new Error(broke);
    expect(broke.notice).toContain("The doc anchors check (`scripts/doc-anchors.mts`) couldn't run: the parser broke. This round opened unread");

    Object.assign(anchorsRun, { worker: path.join(dir, "hangs.mjs"), bound: 300 });
    const hung = await world(MAIN);
    pushFiles(hung, "The count has a zero", { "src/count.ts": MOVED });
    const late = await ask(hung);
    if (typeof late === "string") throw new Error(late);
    expect(late.notice).toContain("The doc anchors check (`scripts/doc-anchors.mts`) gave no answer within 0.3 s, so this round opened unread");
  });
});

describe("the suite reach gate, before the round (AFK-14849)", () => {
  const CHECKS = ["image: node:24", "checks:", "  suite:", "    run: vitest run", "    report: test-results/vitest.json", "    tests:", '      files: ["**/*.test.ts"]', "      run: vitest run $AFK_TEST_FILES", ""].join("\n");
  /** Main: a transcript the wide test loads, a domain slice only its own narrow test loads. */
  const MAIN = {
    ".afk/checks.yaml": CHECKS,
    "src/transcript.ts": 'export const NEW_TEAM = "New team";\n',
    "src/domain/teams.ts": 'export const SETTLED_WORDS = { added: "Added as proposed" };\n',
    "src/wide.test.ts": 'import { NEW_TEAM } from "./transcript";\n',
    "src/teams.test.ts": 'import { SETTLED_WORDS } from "./domain/teams";\n',
  };
  /** The transcript taking the slice's constant at run time, as AFK-14771's 19e69adc2 did. */
  const TAKES = { "src/transcript.ts": 'import { SETTLED_WORDS } from "./domain/teams";\nexport const NEW_TEAM = "New team";\nexport const W = SETTLED_WORDS;\n' };

  /** The suite's whole run on main, timed: the wide test 90% of it, the narrow one 10%. */
  async function timedSuite(w: World): Promise<void> {
    const landing = await db.createLanding({ productId: w.product.id, repoName: w.repoName, sessionId: w.doSession.id, ref: w.todo.ref, branch: "earlier", headSha: "abc" });
    const run = await db.startCheckRun({ productId: w.product.id, repoName: w.repoName, landingId: landing.id, name: "suite", trigger: "land", sha: "abc" });
    await db.recordTestFileTimes(run.id, [{ file: "src/wide.test.ts", ms: 90 }, { file: "src/teams.test.ts", ms: 10 }], 2, true);
    await db.finishCheckRun(run.id, "passed", "");
  }

  it("refuses an import that takes a narrow module past half the suite's time, and opens the round once a commit explains it", async () => {
    const w = await world(MAIN);
    await timedSuite(w);
    pushFiles(w, "The transcript says how a team settled", TAKES);
    const refused = await ask(w);
    if (typeof refused !== "string") throw new Error(`no refusal: ${JSON.stringify(refused)}`);
    expect(refused).toContain("`src/transcript.ts` (90.0% at the head) imports `src/domain/teams.ts` at run time, which takes it from 10.0% of the suite's time at the merge base to 100.0% at the head.");
    expect(refused).toContain("No Verify was asked for.");
    expect(await rounds(w)).toBe(0);

    pushFiles(w, "The reason is written down\n\nThe suite reach of `src/domain/teams.ts` rises: its words can't move.", { "README.md": "why\n" });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toContain("which your Verify judges against rule 6.11");
    expect(await ended(w)).toEqual(["refused: suite_reach", "opened"]);
  });

  it("opens the round with a notice where no whole run was timed, or its worker fails", async () => {
    const untimed = await world(MAIN);
    pushFiles(untimed, "The transcript says how a team settled", TAKES);
    const unread = await ask(untimed);
    if (typeof unread === "string") throw new Error(unread);
    expect(unread.notice).toContain("`suite`, the check main's .afk/checks.yaml declares `tests:` on, has no whole run with its files timed. This round opened unread");

    const dir = path.join(sandbox.home, "reach-workers");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "throws.mjs"), 'throw new Error("the graph broke");\n');
    reachRun.worker = path.join(dir, "throws.mjs");
    onTestFinished(() => void (reachRun.worker = null));
    const broke = await world(MAIN);
    await timedSuite(broke);
    pushFiles(broke, "The transcript says how a team settled", TAKES);
    const failed = await ask(broke);
    if (typeof failed === "string") throw new Error(failed);
    expect(failed.notice).toContain("afk's suite reach reading couldn't run: the graph broke. This round opened unread");
  });
});
