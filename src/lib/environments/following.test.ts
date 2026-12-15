import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { EnvironmentInstall, ProductEnvironment } from "../domain/releases";
import type { HarnessSession } from "../domain/sessions";
import type { Todo } from "../domain/todos";

/**
 * A Do's own environment is a copy that follows its branch (AFK-5508): held
 * by the Do as copies are, one per Do, redeployed in place as its branch
 * moves, and ended at its landing, once its Do rests, or at a copy's most age.
 */
const world = vi.hoisted(() => ({
  products: [] as Product[],
  rows: [] as ProductEnvironment[],
  deploys: [] as { env: string; sha: string; follows?: string }[],
  agentsClosed: [] as string[],
  sessions: new Map<string, Partial<HarnessSession>>(),
  todos: new Map<string, Partial<Todo>>(),
  gitDir: "",
  /** A deploy that hasn't finished: its copy stays deploying. */
  hang: false,
  /** Whether each deploy ran as part of a call through afk-tool (AFK-7504). */
  marked: [] as boolean[],
  /** Deploys go through deploy.ts's own queue, each held in the cell until the test lets it end (AFK-7942). */
  real: false,
  inCell: [] as { sha: string; end: () => void; fail: (why: string) => void }[],
}));

vi.mock("../store/bound/environments", () => ({
  listEnvironments: async (id: string) => world.rows.filter((r) => r.productId === id),
  getEnvironment: async (id: string, name: string) => world.rows.find((r) => r.productId === id && r.name === name) ?? null,
  touchEnvironment: async () => {},
  removeEnvironment: async () => true,
  // As the store writes them (AFK-7942): a re-aim in place, and a write held to its commit where it names one.
  startEnvironmentDeploy: async (productId: string, name: string, o: { namespace: string | null; sha: string; requestedBy: string; holder?: string; follows?: string }) => {
    let row = world.rows.find((r) => r.productId === productId && r.name === name);
    if (!row) {
      row = { id: `${productId}/${name}`, productId, name, images: {}, deployedAt: null, touchedAt: null, createdAt: new Date().toISOString(), holder: null, follows: null } as unknown as ProductEnvironment;
      world.rows.push(row);
    }
    Object.assign(row, { namespace: o.namespace, sha: o.sha, state: "deploying", step: null, output: null, requestedBy: o.requestedBy, holder: o.holder ?? row.holder, follows: o.follows ?? row.follows });
    return { ...row };
  },
  updateEnvironment: async (id: string, patch: Partial<ProductEnvironment>, opts: { onlyAt?: string } = {}) => {
    const row = world.rows.find((r) => r.id === id);
    if (!row || (opts.onlyAt !== undefined && row.sha !== opts.onlyAt)) return false;
    Object.assign(row, patch, patch.state && patch.state !== "deploying" ? { step: patch.step ?? null } : {});
    return true;
  },
  // As the store writes them (AFK-11168): by id, whatever commit the row names.
  addEnvironmentInstall: async (id: string, set: EnvironmentInstall) => {
    const row = world.rows.find((r) => r.id === id);
    if (row) row.installs = [...(row.installs ?? []).filter((s) => s.deploy !== set.deploy), set];
  },
  settleEnvironmentInstall: async (id: string, set: EnvironmentInstall) => {
    const row = world.rows.find((r) => r.id === id);
    if (!row) return;
    const list = row.installs ?? [];
    const at = list.findIndex((s) => s.deploy === set.deploy);
    row.installs = [set, ...(at >= 0 ? list.slice(at + 1) : list)];
  },
}));
vi.mock("../store/bound/products", () => ({
  listProducts: async () => world.products,
  getTodo: async (id: string) => world.todos.get(id) ?? null,
  getProduct: async (id: string) => world.products.find((p) => p.id === id) ?? null,
}));
vi.mock("../cells/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cells/environments")>()),
  deployInCell: async (o: { sha: string; step: (s: string) => Promise<void> }) => {
    await o.step(`building ${o.sha.slice(0, 7)}`);
    return new Promise((resolve, reject) => world.inCell.push({ sha: o.sha, end: () => resolve({ web: `web:${o.sha.slice(0, 7)}` }), fail: (why) => reject(new Error(why)) }));
  },
}));
vi.mock("../store/bound/sessions", () => ({ getSession: async (id: string) => world.sessions.get(id) ?? null }));
vi.mock("../store/bound/cells", () => ({ getCell: async () => ({ sessionBudget: 10 }) }));
vi.mock("./place", () => ({ placeOfClientNow: async () => ({ kind: "cell", cellId: "cell-1" }) }));
vi.mock("../cells/sessions", () => ({ reportedHere: () => false }));
vi.mock("../gateway/copy-driver", () => ({ driveCopy: async () => {} }));
vi.mock("../mac-service/env-agent", () => ({
  closeEnvironmentAgents: async (_p: Product, env: string) => (world.agentsClosed.push(env), 0),
}));
vi.mock("./declared", () => ({
  declaredEnvironment: async () => ({ spec: { kind: "cluster", deploy: {}, images: [] }, repo: { name: "app", localPath: world.gitDir }, error: null }),
  environmentNames: (_p: Product, env: string) => ({ namespace: `ns-${env}`, host: `${env}.example.test` }),
  environmentUrl: async (_p: Product, env: string) => `https://${env}.example.test/`,
}));
vi.mock("./deploy", () => ({
  environmentsEnabled: () => true,
  gitDirOf: () => world.gitDir,
  resolveSha: async (_p: Product, _r: unknown, ref: string) => ref,
  removeNamespacesPrefixed: async () => 0,
  removeEnvironmentNow: async (_p: Product, env: string) => {
    world.rows = world.rows.filter((r) => r.name !== env);
  },
  deployEnvironment: async (p: Product, env: string, o: { sha: string; holder?: string; follows?: string; requestedBy: string }) => {
    if (world.real) {
      world.deploys.push({ env, sha: o.sha, ...(o.follows ? { follows: o.follows } : {}) });
      const actual = await vi.importActual<typeof import("./deploy")>("./deploy");
      return actual.deployEnvironment(p, env as never, o);
    }
    world.deploys.push({ env, sha: o.sha, ...(o.follows ? { follows: o.follows } : {}) });
    world.marked.push((await import("../call-via")).calledByCommand());
    let row = world.rows.find((r) => r.productId === p.id && r.name === env);
    if (!row) {
      row = { id: `${p.id}/${env}`, productId: p.id, name: env, namespace: `ns-${env}`, images: {}, step: null, output: null, requestedBy: "do", startedAt: null, deployedAt: null, updatedAt: new Date().toISOString(), touchedAt: null, createdAt: new Date().toISOString(), holder: null, follows: null, sha: null, state: "deploying" } as ProductEnvironment;
      world.rows.push(row);
    }
    Object.assign(row, { sha: o.sha, state: world.hang ? "deploying" : "deployed", holder: o.holder ?? row.holder, follows: o.follows ?? row.follows });
    return { queued: row, done: world.hang ? new Promise(() => {}) : Promise.resolve(row) };
  },
}));

const { COPY_IDLE_MS, COPY_MAX_AGE_MS, copyEnds, followCopies, followedBranch, holderRests, startCopy } = await import("./copies");
const { ownEnvironment, tearDownOwn } = await import("./own");
const { viaCommand } = await import("../call-via");
const { log: serverLog } = await import("../log");

let git: (...a: string[]) => string;
let product: Product;

beforeEach(() => {
  world.hang = false;
  world.real = false;
  world.inCell = [];
  world.marked = [];
  delete process.env.AFK_COMMAND_HOLD_MS;
  world.rows = [];
  world.deploys = [];
  world.agentsClosed = [];
  world.sessions.clear();
  world.todos.clear();
  world.gitDir = mkdtempSync(path.join(tmpdir(), "afk-following-"));
  git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: world.gitDir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("branch", "s/AFK-5508/one");
  product = { id: "p1", slug: "afk", name: "afk", clientId: "c1", managed: true, repos: [{ name: "app", cloned: true, localPath: world.gitDir }] } as unknown as Product;
  world.products = [product];
  // The Do is in a turn.
  world.sessions.set("s-1", { id: "s-1", altitude: "todo", attachId: "t-1", status: "running" });
  world.todos.set("t-1", { id: "t-1", state: "open", onActivityAt: new Date().toISOString(), waitOn: null });
});

function push(branch: string): string {
  git("checkout", "-q", branch);
  git("commit", "-q", "--allow-empty", "-m", `on ${branch}`);
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  return head;
}

describe("the holder (AFK-5508)", () => {
  it("is the Do, and its copy is named as copies are, following its branch under its own ref", async () => {
    const head = git("rev-parse", "s/AFK-5508/one");
    const own = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    expect(own.state).toBe("deployed");
    expect(own.name).toMatch(new RegExp(`^do-copy-${head.slice(0, 7)}-[0-9a-f]{4}$`));
    expect(own.holder).toBe("session:s-1");
    expect(own.follows).toBe("s/AFK-5508/one");
    expect(own.url).toBe(`https://${own.name}.example.test/`);
    expect(own.next).toMatch(/follows your branch/);
    expect(own.next).toMatch(/may still serve the commit before.*drive the copy only once it answers `deployed` at your new head's `sha`/);
  });

  it("follows only its own ref's branches, whatever prefix the branch is named with", () => {
    expect(followedBranch("AFK-5508", "s/AFK-1/other")).toBe("s/AFK-5508/other");
    expect(followedBranch("AFK-5508", "one")).toBe("s/AFK-5508/one");
  });

  it("refuses a branch that isn't pushed", async () => {
    await expect(ownEnvironment(product, "AFK-5508", "nowhere", "s-1", 1000)).rejects.toThrow(/no branch s\/AFK-5508\/nowhere in app on afk's remote: push it there first/);
  });

  it("is one per Do: a second call keeps the copy, and naming another branch re-aims it in place", async () => {
    const first = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    const again = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    expect(again.name).toBe(first.name);
    expect(world.deploys).toHaveLength(1);
    git("branch", "s/AFK-5508/two");
    const two = push("s/AFK-5508/two");
    const aimed = await ownEnvironment(product, "AFK-5508", "two", "s-1", 1000);
    expect(aimed.name).toBe(first.name);
    expect(aimed.sha).toBe(two);
    expect(aimed.follows).toBe("s/AFK-5508/two");
    expect(world.rows.filter((r) => r.follows)).toHaveLength(1);
  });

  it("is never handed back for a pinned copy at the same commit", async () => {
    const own = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    const pinned = await startCopy(product, own.sha, "session:s-1", { waitMs: 1000 });
    expect(pinned.name).not.toBe(own.name);
    expect(pinned.follows).toBeUndefined();
  });
});

/* AFK-7504: a call through afk-tool runs in a shell call, which can't hold 20 minutes. */
describe("a pinned copy asked for through afk-tool", () => {
  it("hands back the copy still deploying at the command's hold, and the same call again waits on that copy, deploying nothing more", async () => {
    process.env.AFK_COMMAND_HOLD_MS = "50";
    world.hang = true;
    const sha = git("rev-parse", "s/AFK-5508/one");
    const first = await viaCommand(() => startCopy(product, sha, "session:s-1"));
    expect(first.state).toBe("deploying");
    const again = await viaCommand(() => startCopy(product, sha, "session:s-1"));
    expect(again.name).toBe(first.name);
    expect(world.deploys).toHaveLength(1);
    // The deploy is the copy's own work, never the call's.
    expect(world.marked).toEqual([false]);
    // Deployed meanwhile, the same call hands it back deployed.
    world.rows.find((r) => r.name === first.name)!.state = "deployed";
    expect((await viaCommand(() => startCopy(product, sha, "session:s-1"))).state).toBe("deployed");
    expect(world.deploys).toHaveLength(1);
  });
});

describe("the follow (AFK-5508)", () => {
  it("redeploys the copy in place at its branch's new head, and leaves it be where the head stands", async () => {
    const own = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    expect(await followCopies()).toBe(0);
    const head = push("s/AFK-5508/one");
    expect(await followCopies()).toBe(1);
    expect(world.deploys.at(-1)).toEqual({ env: own.name, sha: head, follows: "s/AFK-5508/one" });
    expect(world.rows.find((r) => r.name === own.name)?.sha).toBe(head);
    expect(await followCopies()).toBe(0);
  });

  it("deploys nothing for a Do that rests, nor for one still deploying", async () => {
    const own = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    push("s/AFK-5508/one");
    world.rows.find((r) => r.name === own.name)!.state = "deploying";
    expect(await followCopies()).toBe(0);
    world.rows.find((r) => r.name === own.name)!.state = "deployed";
    world.sessions.get("s-1")!.status = "ended";
    world.todos.get("t-1")!.restAt = new Date(Date.now() + 3_600_000).toISOString();
    expect(await followCopies()).toBe(0);
  });
});

/* AFK-7942: a push while the copy still deploys the head before it. */
describe("a push while the copy still deploys the one before", () => {
  async function until(what: () => boolean): Promise<void> {
    for (let i = 0; !what(); i++) {
      if (i > 400) throw new Error("never came");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** The copy deploying `one`'s head in the cell, re-aimed at a newer head while it does. */
  async function reAimedMidDeploy() {
    process.env.AFK_ENVIRONMENTS = "1";
    world.real = true;
    const first = git("rev-parse", "s/AFK-5508/one");
    const firstCall = ownEnvironment(product, "AFK-5508", "one", "s-1", 50);
    await until(() => world.inCell.length === 1);
    const row = () => world.rows.find((r) => r.follows)!;
    expect(row()).toMatchObject({ sha: first, state: "deploying", step: `building ${first.slice(0, 7)}` });
    const head = push("s/AFK-5508/one");
    const again = await ownEnvironment(product, "AFK-5508", "one", "s-1", 50);
    expect(again).toMatchObject({ sha: head, state: "deploying" });
    return { first, head, row, firstCall };
  }

  afterEach(() => {
    delete process.env.AFK_ENVIRONMENTS;
    vi.restoreAllMocks();
  });

  it("stays deploying at the new head once the old deploy ends, until the new head's own deploy ends there", async () => {
    const said = vi.spyOn(serverLog, "info");
    const { first, head, row, firstCall } = await reAimedMidDeploy();
    world.inCell[0].end();
    // The old deploy ended, and the new head's goes on to the cell.
    await until(() => world.inCell.length === 2);
    expect(world.inCell[1].sha).toBe(head);
    expect(row()).toMatchObject({ sha: head, state: "deploying", step: `building ${head.slice(0, 7)}` });
    expect(said.mock.calls.map((c) => c[1])).toContain(`afk ${row().name} deployed ${first.slice(0, 7)}, but a later request had re-aimed it, so its row is left to the deploy queued behind it`);
    // What the superseded deploy installed is still named on the row, which the cell's Zot keeps (AFK-11168).
    expect(row().installs?.map((s) => s.sha)).toEqual([first]);
    expect((await ownEnvironment(product, "AFK-5508", "one", "s-1", 50)).state).toBe("deploying");
    world.inCell[1].end();
    await until(() => row().state === "deployed");
    expect(row()).toMatchObject({ sha: head, images: { web: `web:${head.slice(0, 7)}` } });
    expect(row().output).toContain(`runs ${head.slice(0, 7)}`);
    await firstCall;
    expect(world.inCell).toHaveLength(2);
  });

  it("stays deploying at the new head once the old deploy fails, until the new head's own deploy ends there", async () => {
    const said = vi.spyOn(serverLog, "info");
    const { first, head, row, firstCall } = await reAimedMidDeploy();
    world.inCell[0].fail("the build broke");
    await until(() => world.inCell.length === 2);
    expect(world.inCell[1].sha).toBe(head);
    expect(row()).toMatchObject({ sha: head, state: "deploying" });
    expect(row().output).not.toContain("the build broke");
    expect(said.mock.calls.map((c) => c[1])).toContain(`afk ${row().name} failed (the build broke) at ${first.slice(0, 7)}, but a later request had re-aimed it, so its row is left to the deploy queued behind it`);
    world.inCell[1].end();
    await until(() => row().state === "deployed");
    expect(row().sha).toBe(head);
    await firstCall;
  });
});

describe("the teardown (AFK-5508)", () => {
  const now = new Date("2026-11-08T15:00:00Z");
  const facts = (rests: boolean) => ({ now, live: undefined, processKind: false, holderLive: async () => true, holderRests: async () => rests });
  const following = { state: "deployed" as const, holder: "session:s-1", namespace: "ns", follows: "s/AFK-5508/one", touchedAt: new Date(now.getTime() - 2 * COPY_IDLE_MS).toISOString(), updatedAt: new Date(now.getTime() - 2 * COPY_IDLE_MS).toISOString(), createdAt: new Date(now.getTime() - 3_600_000).toISOString() };

  it("keeps a following copy unused past the idle while its Do works, and ends it once the Do rests", async () => {
    expect(await copyEnds(following, facts(false))).toBeNull();
    expect(await copyEnds(following, facts(true))).toMatch(/rests or is parked on something other than its Verify or landing/);
  });

  it("ends every copy at its most age from its first deploy, whatever redeployed it since", async () => {
    const old = { ...following, createdAt: new Date(now.getTime() - COPY_MAX_AGE_MS).toISOString(), startedAt: now.toISOString() };
    expect(await copyEnds(old, facts(false))).toMatch(/24 hours since its first deploy/);
    const pinned = { ...old, follows: null, touchedAt: now.toISOString(), updatedAt: now.toISOString() };
    expect(await copyEnds(pinned, facts(false))).toMatch(/24 hours/);
    // A row from before reads its age from its start.
    expect(await copyEnds({ ...pinned, createdAt: null, startedAt: old.createdAt }, facts(false))).toMatch(/24 hours/);
  });

  it("reads a Do as resting once its session has ended and it waits on anything but its Verify or landing", async () => {
    expect(await holderRests("session:s-1")).toBe(false);
    world.sessions.get("s-1")!.status = "ended";
    world.todos.get("t-1")!.waitOn = { kind: "verify", verificationId: "v", repo: "afk", branch: "one", round: 1 };
    expect(await holderRests("session:s-1")).toBe(false);
    world.todos.get("t-1")!.waitOn = { kind: "landing", landingId: "l", repo: "afk", branch: "one" };
    expect(await holderRests("session:s-1")).toBe(false);
    world.todos.get("t-1")!.waitOn = { kind: "sitting" };
    expect(await holderRests("session:s-1")).toBe(true);
    world.todos.get("t-1")!.waitOn = null;
    expect(await holderRests("session:s-1")).toBe(true);
    expect(await holderRests("part:replay")).toBe(false);
  });

  it("ends the Do's following copies at its landing, its Mac agent with each, and nobody else's", async () => {
    const own = await ownEnvironment(product, "AFK-5508", "one", "s-1", 1000);
    world.sessions.set("s-2", { id: "s-2", altitude: "todo", attachId: "t-2", status: "running" });
    git("branch", "s/AFK-9/x");
    world.rows.push({ ...world.rows[0], id: "other", name: "do-copy-1234567-abcd", holder: "session:s-2", follows: "s/AFK-9/x" });
    expect(await tearDownOwn(product, "AFK-5508")).toBe(true);
    expect(world.rows.map((r) => r.name)).toEqual(["do-copy-1234567-abcd"]);
    expect(world.agentsClosed).toContain(own.name);
    expect(await tearDownOwn(product, "AFK-5508")).toBe(false);
  });
});
