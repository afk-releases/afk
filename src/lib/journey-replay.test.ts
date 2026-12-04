import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { freePorts, onFreePorts, PortTaken } from "../../cell-agent/free-ports.fixture.ts";
import { runPodScript, servesNothing } from "./pod-script.fixture";
import { parseChecks } from "./checks";
import type { BlobRun } from "./journey-blob";

/**
 * The replay runner (AFK-3636) on real git and a scratch store: what it asks
 * for, one at a time per product, and how a replay against a copy ends. The
 * copy and the blob report stand in, so the command runs on the host as the
 * runner runs it, with the base URL in the variable the file names.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-journey-replay-"));
  process.env.AFK_HOME = home;
  return {
    home,
    hub: false,
    run: null as BlobRun | null,
    copies: [] as string[],
    ended: [] as string[],
    // A hub's cell (AFK-3703): what the pod was asked to run, and what its compose sent back.
    pods: [] as { check: { run: string | null; memoryBytes: number; cpuMillis: number | null; timeoutMs: number; report: unknown }; mounts: { kit: string | null; labels?: unknown }; surfaces?: unknown; sha: string }[],
    cameBack: null as unknown,
    // A terminal's run (AFK-4638): how it ended, read in its cell, or its chunks as Colima stamped them.
    recordState: "passed",
    read: undefined as unknown,
    chunks: undefined as { at: number; data: string }[] | undefined,
    // What the pod's log came to, as its cell's place hands it back.
    output: "pod output",
    // What record() says before it comes back, first to last: a cell's refusal for room, say.
    refusals: [] as string[],
    // Where set, record() waits on it, or on its run being stopped (AFK-4477); and how many waited at once, at most.
    hold: null as Promise<void> | null,
    inPod: 0,
    mostInPod: 0,
    // Where set, record() comes back as a pod that found no room in its cell within its bound (AFK-8989).
    recordRoom: false,
    stopped: [] as string[],
    // Pin reads that fail before one succeeds, by the commit read (AFK-4548).
    pinFails: new Map<string, number>(),
    // Called as the runner reads a replay's journey, before it registers its stop (AFK-4548).
    onJourney: null as ((id: string) => Promise<void>) | null,
    // Where set, the next checkShell() says it is inside, then waits on `held`: after a replay registers its stop, before it asks its place (AFK-10063).
    shellHold: null as { held: Promise<void>; inside: () => void } | null,
    // The Q2 target the product's accepted register signs, in ms, or null for none (AFK-4637); and what Q2's owner was told.
    q2: null as number | null,
    told: [] as { to: { productId: string; job: string }; key: string; said: { message: string; event: { type: string; payload: unknown } } }[],
    // Which test runs now (AFK-7539): a test past its timeout runs on beside the next, which vitest
    // doesn't stop, so what it set back as it unwinds must leave the next test's state alone.
    test: 0,
  };
});

// The code's git and the tests' own run through a small process of the file's own (AFK-6046): a fork of
// this worker, once it holds the store, costs several of one from a bare node (AFK-9477). The pods' commands
// below stay on the real execFileSync.
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
vi.mock("./quality-targets", async (orig) => ({
  ...(await orig<typeof import("./quality-targets")>()),
  readQualityTargets: async () =>
    sandbox.q2 === null ? { ok: false, why: "the product has no Quality register" } : { ok: true, targets: { Q1: 1000, Q2: sandbox.q2, Q5: 0.001 }, line: "targets: …" },
}));
vi.mock("./role-words", () => ({
  tellRole: async (to: { productId: string; job: string }, key: string, said: { message: string; event: { type: string; payload: unknown } }) => {
    sandbox.told.push({ to, key, said });
    return { told: true };
  },
}));

vi.mock("./delivery/source", async (orig) => {
  const real = await orig<typeof import("./delivery/source")>();
  return {
    ...real,
    pinAt: async (git: string, source: Parameters<typeof real.pinAt>[1], commit: string) => {
      const fails = sandbox.pinFails.get(commit) ?? 0;
      if (fails > 0) {
        sandbox.pinFails.set(commit, fails - 1);
        return null;
      }
      return real.pinAt(git, source, commit);
    },
  };
});
vi.mock("./store/bound/journeys", async (orig) => {
  const real = await orig<typeof import("./store/bound/journeys")>();
  return ({
  ...real,
  getJourney: async (id: string) => {
      const journey = await real.getJourney(id);
      await sandbox.onJourney?.(id);
      return journey;
    },
});
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", AFK_URL: "http://board", AFK_SESSION_ID: "s" }),
}));
vi.mock("./hub", () => ({ onHub: () => sandbox.hub }));
vi.mock("./environments/copies", () => ({
  copyDir: (_p: unknown, name: string) => require("node:path").join(sandbox.home, "copies", name),
  startCopy: async (_p: unknown, sha: string) => {
    const name = `do-copy-${sha.slice(0, 7)}-abcd`;
    sandbox.copies.push(sha);
    return { name, state: "deployed", url: "http://127.0.0.1:2600/", sha, holder: "part:journey-replay", namespace: null };
  },
  endCopy: async (_p: unknown, name: string) => {
    sandbox.ended.push(name);
    return true;
  },
}));
vi.mock("./check-place", async (orig) => ({
  ...(await orig<typeof import("./check-place")>()),
  checkShell: async () => {
    const hold = sandbox.shellHold;
    sandbox.shellHold = null;
    if (hold) {
      hold.inside();
      await hold.held;
    }
    return {};
  },
  placeFor: () => ({
    record: async (ctx: { sha: string }, _file: unknown, check: (typeof sandbox.pods)[number]["check"], mounts: { kit: string | null; signal?: AbortSignal }, surfaces?: unknown) => {
      sandbox.pods.push({ check, mounts, surfaces, sha: ctx.sha });
      const refused = sandbox.refusals.shift();
      if (refused) throw new Error(refused);
      if (sandbox.hold) {
        sandbox.mostInPod = Math.max(sandbox.mostInPod, ++sandbox.inPod);
        const signal = mounts.signal;
        const stop = new Promise<"stopped">((resolve) => (signal?.aborted ? resolve("stopped") : signal?.addEventListener("abort", () => resolve("stopped"), { once: true })));
        const ended = await Promise.race([sandbox.hold, stop]).finally(() => sandbox.inPod--);
        if (ended === "stopped") {
          sandbox.stopped.push(ctx.sha);
          return { state: "stopped", output: "stopped", result: null };
        }
      }
      if (sandbox.recordRoom) return { state: "error", output: "[afk] its cell's checks namespace had no room for its pod for 35 min", result: null, room: true };
      return { state: sandbox.recordState, output: sandbox.output, result: sandbox.cameBack, ...(sandbox.read !== undefined ? { read: sandbox.read } : {}), ...(sandbox.chunks ? { chunks: sandbox.chunks } : {}) };
    },
  }),
}));
vi.mock("./journey-blob", async (orig) => ({ ...(await orig<typeof import("./journey-blob")>()), blobEvents: async () => [], readBlobRun: () => sandbox.run }));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/journey-replay-queue")), ...(await import("./store/bound/journey-replays")), ...(await import("./store/bound/journey-runs")), ...(await import("./store/bound/journeys")), ...(await import("./store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { askReplays, copyPlace, endUnwanted, peakOf, POD_COPY_PROBE_S, podReplayCheck, podReplayRun, replayPlace, replaysSettled } = await import("./journey-replay");
const { sweepReplays } = await import("./journey-replay-sweep");
const { askWaitingReplays } = await import("./delivery/replay-waits");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", args, { cwd, encoding: "utf8" })).stdout.trim();
/**
 * Commits what `checkout` holds as the first commit on main, and makes `bare` a clone of it with no remote, as
 * prepareBare would mirror it, in one command (AFK-9477): prepareBare then finds the bare mirrored and spawns
 * nothing. Returns the commit.
 */
const firstCommit = async (checkout: string, bare: string, message: string) =>
  (await promisify(execFile)("sh", ["-c", `git init -q -b main && git add . && git ${AUTHOR.join(" ")} commit -qm "$1" && git clone -q --bare . "$2" && git -C "$2" remote remove origin && git rev-parse HEAD`, "sh", message, bare], { cwd: checkout, encoding: "utf8" })).stdout.trim();

const COPY = "copy:\n  run: sh e2e/serve.sh $PORT\n  health: /api/version\n  memory: 8g\n  cpu: 3000m\n";
const CHECKS = "image: node:24\nchecks:\n  e2e:\n    run: pnpm e2e\n    report: test-results/e2e.json\n    timeout: 15m\n    memory: 5g\n    cpu: 1250m\n";
const FILE = (ref: string, baseUrl: string | null, copy = COPY, extra = "") =>
  `${baseUrl ? `base_url: ${baseUrl}\n` : ""}${copy}journeys:\n  ${ref}:\n    test:\n      file: e2e/pay.spec.ts\n      name: a guest pays\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces:\n      - kind: browser\n        name: Desk\n${extra}`;

/** A product whose repo declares one complete journey, or two with `tips`; `baseUrl` null leaves base_url: out. */
async function world(baseUrl: string | null = "E2E_BASE_URL", copy = COPY, extra = "", tips = false) {
  const p = await db.createProduct(`replay ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  const product = (await db.getProduct(p.id))!;
  const pays = await db.addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  const tipped = tips ? await db.addJourney({ productId: product.id, title: "A guest tips", roles: ["Guest"], why: "Thanks." }) : null;
  const second = tipped ? `  ${tipped.ref}:\n    test:\n      file: e2e/pay.spec.ts\n      name: a guest tips\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces:\n      - kind: browser\n        name: Desk\n` : "";
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  writeFileSync(path.join(repo.localPath, ".afk/journeys.yaml"), FILE(pays.ref, baseUrl, copy, extra) + second);
  writeFileSync(path.join(repo.localPath, ".afk/checks.yaml"), CHECKS);
  const bare = bareRepoPath(product.slug, "app");
  const head = await firstCommit(repo.localPath, bare, "Declare the journey");
  await prepareBare(bare, repo.localPath);
  await db.completeJourneys(product.id, [pays.ref, ...(tipped ? [tipped.ref] : [])]);
  // The copy's tree, where the product's command runs: it writes the base URL it was given.
  const tree = path.join(sandbox.home, "copies", `do-copy-${head.slice(0, 7)}-abcd`, "tree");
  mkdirSync(path.join(tree, "e2e"), { recursive: true });
  writeFileSync(path.join(tree, "e2e/pay.sh"), `echo "$E2E_BASE_URL $*" > given.txt\necho "$AFK_URL" > board.txt\n`);
  return { product, pays, tipped, bare, head, tree, ask: () => askReplays({ product, repo: "app", git: bare, version: head }) };
}

const step = (title: string, error: string | null = null) => ({ title, at: 0, error });

beforeEach(() => {
  sandbox.test++;
});

describe("journey replays (AFK-3636)", () => {
  beforeEach(() => {
    sandbox.hub = true;
    sandbox.cameBack = { kind: "no-pages" };
    sandbox.recordRoom = false;
  });
  afterEach(() => {
    sandbox.hub = false;
  });

  it("asks for each complete journey at the version once, never while one is under way", async () => {
    const w = await world();
    expect(await w.ask()).toEqual([w.pays.ref]);
    // Under way: the gate reads it so, and nothing more is asked.
    const [row] = await db.replaysAt([w.pays.id], [w.head]);
    expect(row).toMatchObject({ state: "running", place: copyPlace(w.head), repoName: "app" });
    expect(await w.ask()).toEqual([]);
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0].state).toBe("passed");
    // Replayed there already.
    expect(await w.ask()).toEqual([]);
  });

  it("runs a product's replays at one commit together, each a pod of its own waiting for room in its cell (AFK-8989)", async () => {
    sandbox.mostInPod = 0;
    let release = () => {};
    sandbox.hold = new Promise<void>((r) => (release = r));
    const w = await world("E2E_BASE_URL", COPY, "", true);
    expect(await w.ask()).toEqual([w.pays.ref, w.tipped!.ref]);
    await vi.waitFor(() => expect(sandbox.inPod).toBe(2), { timeout: 10_000 });
    release();
    sandbox.hold = null;
    await replaysSettled();
    expect(sandbox.mostInPod).toBe(2);
    expect((await db.replaysAt([w.pays.id, w.tipped!.id], [w.head])).map((r) => r.state)).toEqual(["passed", "passed"]);
  });

  it("keeps a replay whose pod found no room under way, and runs it again at the next sweep, never lost (AFK-8989)", async () => {
    const w = await world();
    sandbox.recordRoom = true;
    await w.ask();
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "running" });
    sandbox.recordRoom = false;
    await sweepReplays();
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "passed", lost: false });
  });

  it("fails without starting a copy where the file names no base_url", async () => {
    sandbox.run = null;
    const w = await world(null);
    const before = sandbox.copies.length;
    await w.ask();
    await replaysSettled();
    const [row] = await db.replaysAt([w.pays.id], [w.head]);
    expect(row.state).toBe("failed");
    expect(row.error).toContain("names no base_url:");
    expect(sandbox.copies.length).toBe(before);
  });

  it("runs again, after a restart, a replay its server left under way", async () => {
    const w = await world();
    await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: w.head, place: copyPlace(w.head) });
    expect(await sweepReplays()).toBeGreaterThanOrEqual(1);
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0].state).toBe("passed");
  });

  it("writes one set of rows when two asks arrive at once", async () => {
    const w = await world();
    const [a, b] = await Promise.all([w.ask(), w.ask()]);
    expect([...a, ...b]).toEqual([w.pays.ref]);
    await replaysSettled();
    expect((await db.replaysOf([w.pays.id])).length).toBe(1);
  });

  it("replays nothing on the dev server, where it has no cell, and says so (AFK-2282)", async () => {
    sandbox.hub = false;
    const w = await world();
    const pods = sandbox.pods.length;
    await w.ask();
    await replaysSettled();
    const [row] = await db.replaysAt([w.pays.id], [w.head]);
    expect(row).toMatchObject({ state: "failed", error: "this afk is a dev server, which replays nothing: a replay runs in a cell, through a hub" });
    expect(sandbox.pods.length).toBe(pods);
  });
});

describe("journey replays from a cell, on a hub (AFK-3703)", () => {
  const onHub = async <T>(f: () => Promise<T>): Promise<T> => {
    const test = sandbox.test;
    sandbox.hub = true;
    try {
      return await f();
    } finally {
      // Not where this test outlived its timeout: the next one's replays would read no hub (AFK-7539).
      if (sandbox.test === test) sandbox.hub = false;
    }
  };

  it("asks on a hub, and runs the journey's fast check in its cell with the copy beside the test, no kit and the copy's memory and CPU", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await world();
    const before = sandbox.copies.length;
    await onHub(async () => {
      expect(await w.ask()).toEqual([w.pays.ref]);
      await replaysSettled();
    });
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "passed", failedStep: null, place: copyPlace(w.head) });
    const pod = sandbox.pods.at(-1)!;
    expect(pod.sha).toBe(w.head);
    expect(pod.mounts.kit).toBeNull();
    expect(pod.check.memoryBytes).toBe(8 * 1024 ** 3);
    // The copy's cpu: over the fast check's 1250m (AFK-6039).
    expect(pod.check.cpuMillis).toBe(3000);
    expect(pod.check.timeoutMs).toBe(15 * 60_000 + 35 * 60_000);
    expect(pod.check.report).toBeNull();
    expect(pod.check.run).toContain("( sh e2e/serve.sh $PORT ) >");
    expect(pod.check.run).toContain(`export E2E_BASE_URL="$url"`);
    expect(pod.check.run).toContain("sh e2e/pay.sh --reporter=list,blob --trace off");
    // No pinned copy of its own on the hub: the pod serves it.
    expect(sandbox.copies.length).toBe(before);
  });

  it("keeps the highest memory peak its pod said, and ends a failure with it (AFK-4230)", async () => {
    try {
      sandbox.output = "[afk] memory peak: 1073741824\nsome test line\n[afk] memory peak: 7516192768\n[afk] memory peak: 6442450944\n[afk] killed (exit 137): it may have outgrown its memory limit of 8g";
      sandbox.cameBack = { kind: "no-pages" };
      const passed = await world();
      await onHub(async () => {
        await passed.ask();
        await replaysSettled();
      });
      expect((await db.replaysAt([passed.pays.id], [passed.head]))[0]).toMatchObject({ state: "passed", peakBytes: 7516192768, error: null });
      sandbox.cameBack = { kind: "failed", failedStep: "2. Pays", error: "the page closed", steps: [] };
      const failed = await world();
      await onHub(async () => {
        await failed.ask();
        await replaysSettled();
      });
      expect((await db.replaysAt([failed.pays.id], [failed.head]))[0]).toMatchObject({
        state: "failed",
        failedStep: "2. Pays",
        peakBytes: 7516192768,
        error: "the page closed\n[afk] the pod's memory peaked at 7g of its 8g",
      });
      // Nothing said: the record says so, and keeps no peak.
      sandbox.output = "pod output";
      const quiet = await world();
      await onHub(async () => {
        await quiet.ask();
        await replaysSettled();
      });
      expect((await db.replaysAt([quiet.pays.id], [quiet.head]))[0]).toMatchObject({ peakBytes: null, error: "the page closed\n[afk] the pod said no memory peak" });
    } finally {
      sandbox.output = "pod output";
    }
  });

  it("fails naming the step its cell said the test failed in", async () => {
    sandbox.cameBack = { kind: "failed", failedStep: "2. Pays", error: "expect(locator).toBeVisible() failed", steps: [] };
    const w = await world();
    await onHub(async () => {
      await w.ask();
      await replaysSettled();
    });
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "failed", failedStep: "2. Pays", error: "expect(locator).toBeVisible() failed\n[afk] the pod said no memory peak" });
  });

  it("passes only on a kind it reads as a pass: a clip, or a kind it doesn't know, fails the replay", async () => {
    for (const [cameBack, says] of [
      [{ kind: "recorded", durationMs: 1, steps: [] }, "came back with a clip"],
      [{ kind: "partial" }, "came back as partial, which a replay doesn't read as a pass"],
    ] as const) {
      sandbox.cameBack = cameBack;
      const w = await world();
      await onHub(async () => {
        await w.ask();
        await replaysSettled();
      });
      const [row] = await db.replaysAt([w.pays.id], [w.head]);
      expect(row.state).toBe("failed");
      expect(row.error).toContain(says);
    }
  });

  it("hands its cell's place its own bound for room, and fails in the cell's words once that runs out (AFK-4041)", async () => {
    process.env.AFK_REPLAY_ROOM_WAIT_MS = "200";
    // The place waits for room itself (cell.ts, withRoom); past the bound it ends room, with nothing back.
    const quota = `[afk] its cell's checks namespace had no room for its pod for 0 min, the check's bound for that; its cell said:\nPOST /api/v1/namespaces/acme-checks/pods: 403 pods "check-x" is forbidden: exceeded quota: afk-cell, requested: requests.memory=9Gi`;
    try {
      sandbox.cameBack = { kind: "no-pages" };
      sandbox.refusals = [quota];
      const full = await world();
      const pods = sandbox.pods.length;
      await onHub(async () => {
        await full.ask();
        await replaysSettled();
      });
      // One ask of the place: the replay no longer waits round the place's own wait.
      expect(sandbox.pods.length - pods).toBe(1);
      expect(sandbox.pods.at(-1)!.mounts).toMatchObject({ roomMs: 200 });
      const [row] = await db.replaysAt([full.pays.id], [full.head]);
      expect(row.state).toBe("failed");
      expect(row.error).toContain("exceeded quota");
    } finally {
      sandbox.refusals = [];
      delete process.env.AFK_REPLAY_ROOM_WAIT_MS;
    }
  });

  /** A product of `world()` with targets stg and prd, a second commit, and deliveries evaluated waiting on its replays (AFK-4477). */
  async function waiting() {
    const w = await world();
    const repo = w.product.repos[0];
    writeFileSync(path.join(repo.localPath, "README.md"), "B\n");
    await git(repo.localPath, "add", ".");
    await git(repo.localPath, ...AUTHOR, "commit", "-qm", "B");
    await git(w.bare, "fetch", "-q", repo.localPath, "+main:main");
    const b = await git(w.bare, "rev-parse", "main");
    const spec = { kind: "helm", repo: "app", script: "deploy/install.sh", context: "c", credential: null, health: null } as never;
    await db.putDeliveryTarget(w.product.id, "stg", spec);
    await db.putDeliveryTarget(w.product.id, "prd", spec);
    const unmet = { key: "journeys-replayed", label: "journeys replayed: no replay yet of the complete journey", met: false, overridable: true };
    const evaluate = (target: string, version: string) =>
      db.recordEvaluation({ productId: w.product.id, target, version, changes: [], changeText: "~ a change", pins: {}, sessionId: null, job: "ops_manager", evidence: [{ key: "step", label: "step", met: true, overridable: false }, unmet] });
    const askAt = (version: string) => askReplays({ product: w.product, repo: "app", git: w.bare, version });
    const at = async (sha: string) => (await db.replaysAt([w.pays.id], [sha]))[0];
    // Each lets go only of its own test's hold: one past its timeout would let the next test's pod go (AFK-7539).
    const test = sandbox.test;
    let mine = () => {};
    const hold = () => {
      if (sandbox.test === test) sandbox.hold = new Promise<void>((r) => (held = mine = r));
    };
    return { ...w, a: w.head, b, evaluate, askAt, at, hold, release: () => mine() };
  }

  /**
   * A second repo, deploy, whose commit pins the app at `pin`, and a target hub delivering it (AFK-4548):
   * the commit is in afk's copy of deploy only once `fetch` brings it there. With `image`, its
   * hub/release.json names the commit the hub's image is built at, as the hub's does (AFK-3847).
   */
  async function pinnedDeploy(w: Awaited<ReturnType<typeof waiting>>, pin: string, image?: string) {
    const repo = await db.createProductRepo(w.product.id, "deploy");
    mkdirSync(repo.localPath, { recursive: true });
    writeFileSync(path.join(repo.localPath, "README.md"), "deploy\n");
    const bare = bareRepoPath(w.product.slug, "deploy");
    await firstCommit(repo.localPath, bare, "Start");
    await prepareBare(bare, repo.localPath);
    writeFileSync(path.join(repo.localPath, "afk.commit"), `${pin}\n`);
    if (image !== undefined) {
      mkdirSync(path.join(repo.localPath, "hub"), { recursive: true });
      writeFileSync(path.join(repo.localPath, "hub/release.json"), JSON.stringify({ commit: image }));
    }
    await git(repo.localPath, "add", ".");
    await git(repo.localPath, ...AUTHOR, "commit", "-qm", "Pin the app");
    const images = image === undefined ? {} : { images: { repo: "app", from: { hub: "hub/release.json#commit" } } };
    const spec = { kind: "helm", repo: "deploy", script: "deploy/install.sh", context: "c", credential: null, health: null, source: { repo: "app", pin: "afk.commit" }, ...images } as never;
    await db.putDeliveryTarget(w.product.id, "hub", spec);
    const target = (await db.listDeliveryTargets(w.product.id)).find((t) => t.name === "hub")!;
    const askHub = (version: string) => askReplays({ product: w.product, repo: "deploy", git: bare, version, target });
    return { d: await git(repo.localPath, "rev-parse", "main"), fetch: () => git(bare, "fetch", "-q", repo.localPath, "+main:main"), askHub };
  }

  /** What lets the pod held now go on: a test that fails lets it go too, so no other's replaysSettled waits on it. */
  let held = () => {};
  afterEach(async () => {
    held();
    sandbox.hold = null;
    await replaysSettled();
  });

  it("asks a waiting delivery's lost replay once more on the clock, five minutes on, and its line fails on the second loss (AFK-6522)", async () => {
    sandbox.cameBack = null;
    const w = await waiting();
    const replayed = async (id: string) => (await db.getDelivery(id))!.evidence.find((e) => e.key === "journeys-replayed")!;
    await onHub(async () => {
      const d = await w.evaluate("stg", w.a);
      await askWaitingReplays();
      await replaysSettled();
      expect(await w.at(w.a)).toMatchObject({ state: "failed", lost: true, tries: 1 });
      // Read back as waiting, and asked nothing until five minutes have passed.
      await askWaitingReplays();
      expect((await replayed(d.id)).label).toMatch(/^journeys replayed: \S+'s replay on .+ was lost, and runs again at \d{4}-\d\d-\d\d \d\d:\d\d UTC: /);
      expect((await w.at(w.a)).tries).toBe(1);
      // A line stored before AFK-12231 names its hour bare, and still reads as waiting, a reason naming a failure included.
      const stored = (await db.getDelivery(d.id))!.evidence;
      const old = stored.map((e) => (e.key === "journeys-replayed" ? { ...e, label: e.label.replace(/runs again at \d{4}-\d\d-\d\d (\d\d:\d\d UTC): .*/, "runs again at $1: it failed on the image pull") } : e));
      expect(old.find((e) => e.key === "journeys-replayed")!.label).toMatch(/was lost, and runs again at \d\d:\d\d UTC: it failed on the image pull$/);
      expect(await db.setEvaluatedEvidence(d.id, old)).toBe(true);
      const later = Date.now() + 6 * 60_000;
      await askWaitingReplays(later);
      await replaysSettled();
      expect(await w.at(w.a)).toMatchObject({ state: "failed", lost: true, tries: 2 });
      await askWaitingReplays(later);
      expect(await replayed(d.id)).toMatchObject({ met: false, label: expect.stringMatching(/ failed on .+, lost twice: 1\. .+; 2\. /) });
      // A failure waits on nothing: no third replay, however late.
      await askWaitingReplays(later + 60 * 60_000);
      await replaysSettled();
      expect((await w.at(w.a)).tries).toBe(2);
    });
  });

  it("asks for a waiting delivery's replay on the clock's first tick after the slot frees, and its line reads it as replaying (AFK-4477)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      await w.evaluate("stg", w.a);
      expect(await w.askAt(w.a)).toEqual([w.pays.ref]);
      // B is evaluated while A's replay runs, for a delivery still evaluated: it waits.
      const dB = await w.evaluate("prd", w.b);
      await sweepReplays();
      expect(await w.at(w.b)).toBeUndefined();
      expect((await w.at(w.a)).state).toBe("running");
      // A ends; one tick asks for B, with no evaluating or confirming call.
      w.release();
      await replaysSettled();
      expect((await w.at(w.a)).state).toBe("passed");
      w.hold();
      await sweepReplays();
      expect((await w.at(w.b)).state).toBe("running");
      const line = (await db.getDelivery(dB.id))!.evidence.find((e) => e.key === "journeys-replayed")!;
      expect(line).toMatchObject({ met: false, overridable: true });
      expect(line.label).toMatch(/ replaying against /);
      expect(line.label).toContain(w.b.slice(0, 7));
      // Its end is read back too.
      w.release();
      await replaysSettled();
      await sweepReplays();
      expect((await db.getDelivery(dB.id))!.evidence.find((e) => e.key === "journeys-replayed")!.met).toBe(true);
    });
  });

  it("ends a replay whose every delivery was refused or superseded, stopping its pod, so a newer build doesn't wait for it (AFK-4477)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    sandbox.mostInPod = 0;
    const w = await waiting();
    const pods = sandbox.pods.length;
    const shas = () => sandbox.pods.slice(pods).map((p) => p.sha);
    await onHub(async () => {
      w.hold();
      const dA = await w.evaluate("prd", w.a);
      await w.askAt(w.a);
      // A's pod runs before its delivery is refused, so what the sweep ends is a running pod (AFK-10063).
      await vi.waitFor(() => expect(shas()).toContain(w.a), { timeout: 10_000 });
      await db.updateDelivery(dA.id, { state: "refused", finishedAt: new Date().toISOString() });
      const dB = await w.evaluate("prd", w.b);
      await sweepReplays();
      const a = await w.at(w.a);
      expect(a.state).toBe("failed");
      expect(a.error!.split("\n")[0]).toBe(`ended unfinished by afk, not failed by the journey: no evaluated delivery runs ${w.a.slice(0, 7)}, and prd delivery ${dB.id.slice(0, 8)} at ${w.b.slice(0, 7)} waited for the slot`);
      expect(a.error).toContain("only a Production approver's override passes");
      expect((await w.at(w.b)).state).toBe("running");
      // Never two rows at once: A's ended before B's was written.
      expect((await db.replaysUnderWay(w.product.id)).length).toBe(1);
      // A's pod stops, and B's starts and waits. Since AFK-8989 the runner no longer waits for A's run to
      // unwind before B starts, so mostInPod shows A's stop settling on the abort before B reaches its record.
      await vi.waitFor(() => expect(shas()).toEqual([w.a, w.b]), { timeout: 10_000 });
      expect(sandbox.stopped).toContain(w.a);
      expect(sandbox.mostInPod).toBe(1);
      expect((await w.at(w.b)).state).toBe("running");
      w.release();
      await replaysSettled();
      expect((await w.at(w.b)).state).toBe("passed");
    });
  });

  it("lets a replay whose delivery a premature press refused run on where nobody waits, so the build evaluated again reads its result (AFK-4477)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      const dA = await w.evaluate("prd", w.a);
      await w.askAt(w.a);
      await db.updateDelivery(dA.id, { state: "refused", finishedAt: new Date().toISOString() });
      await sweepReplays();
      expect((await w.at(w.a)).state).toBe("running");
      w.release();
      await replaysSettled();
      expect((await w.at(w.a)).state).toBe("passed");
      // Prepared again: the same version, evaluated afresh, reads A's replay.
      const again = await w.evaluate("prd", w.a);
      await sweepReplays();
      const line = (await db.getDelivery(again.id))!.evidence.find((e) => e.key === "journeys-replayed")!;
      expect(line.met).toBe(true);
      expect(line.label).toContain("passed");
      // Only that line was written: the step line stands as it was.
      expect((await db.getDelivery(again.id))!.evidence[0]).toEqual({ key: "step", label: "step", met: true, overridable: false });
      expect((await db.replaysOf([w.pays.id])).length).toBe(1);
    });
  });

  it("ends a stale replay a restart left under way before running it, and never starts its pod (AFK-4477)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      const dA = await w.evaluate("prd", w.a);
      await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: w.a, place: copyPlace(w.a) });
      await db.updateDelivery(dA.id, { state: "superseded", finishedAt: new Date().toISOString() });
      await w.evaluate("stg", w.b);
      const pods = sandbox.pods.length;
      await sweepReplays();
      await replaysSettled();
      expect((await w.at(w.a)).error).toContain("ended unfinished by afk");
      expect((await w.at(w.b)).state).toBe("passed");
      expect(sandbox.pods.slice(pods).map((p) => p.sha)).toEqual([w.b]);
    });
  });

  it("never ends a replay no delivery asked for, and never runs two of a product's at once (AFK-4477)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    sandbox.mostInPod = 0;
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      // Install now's ask, with no delivery behind it.
      await w.askAt(w.a);
      await w.evaluate("prd", w.b);
      await sweepReplays();
      await sweepReplays();
      expect((await w.at(w.a)).state).toBe("running");
      expect(await w.at(w.b)).toBeUndefined();
      expect(await w.askAt(w.b)).toEqual([]);
      expect((await db.replaysUnderWay(w.product.id)).length).toBe(1);
      w.release();
      await replaysSettled();
      w.hold();
      await sweepReplays();
      expect((await db.replaysUnderWay(w.product.id)).map((r) => r.sha)).toEqual([w.b]);
      w.release();
      await replaysSettled();
      expect(sandbox.mostInPod).toBe(1);
    });
  });

  it("ends no replay that a build it can't read yet may run, though a dropped delivery ran it and another waits for the slot (AFK-4548)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      const dA = await w.evaluate("prd", w.a);
      await w.askAt(w.a);
      await db.updateDelivery(dA.id, { state: "refused", finishedAt: new Date().toISOString() });
      // The hub's build pins A, at a commit afk's copy of deploy lacks yet.
      const deploy = await pinnedDeploy(w, w.a);
      await w.evaluate("hub", deploy.d);
      await w.evaluate("prd", w.b);
      await sweepReplays();
      expect((await w.at(w.a)).state).toBe("running");
      expect(await w.at(w.b)).toBeUndefined();
      // Read once it arrives: it runs A, so A runs on.
      await deploy.fetch();
      await sweepReplays();
      expect((await w.at(w.a)).state).toBe("running");
      w.release();
      await replaysSettled();
      expect((await w.at(w.a)).state).toBe("passed");
    });
  });

  it("keeps no build whose pin read failed, and asks for its replays on the next tick that reads it (AFK-4548)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      const deploy = await pinnedDeploy(w, w.b);
      await deploy.fetch();
      await w.evaluate("hub", deploy.d);
      sandbox.pinFails.set(deploy.d, 1);
      await sweepReplays();
      expect(await w.at(w.b)).toBeUndefined();
      await sweepReplays();
      expect((await w.at(w.b)).state).toBe("running");
      w.release();
      await replaysSettled();
      expect((await w.at(w.b)).state).toBe("passed");
    });
  });

  it("asks a hub's replay at the commit its image is built at, not the one its pin names (AFK-3847)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      // The pin moved on to B alone; the image the hub runs is still built at A.
      const deploy = await pinnedDeploy(w, w.b, w.a);
      await deploy.fetch();
      expect(await deploy.askHub(deploy.d)).toEqual([w.pays.ref]);
      expect((await w.at(w.a)).state).toBe("running");
      expect(await w.at(w.b)).toBeUndefined();
      w.release();
      await replaysSettled();
      expect((await w.at(w.a)).state).toBe("passed");
    });
  });

  it("asks no replay of a hub's build whose image commit can't be read, never one of its own commit alone (AFK-3847)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      const deploy = await pinnedDeploy(w, w.b, "f".repeat(40));
      await deploy.fetch();
      expect(await deploy.askHub(deploy.d)).toEqual([]);
      expect(await w.at(w.a)).toBeUndefined();
      expect(await w.at(w.b)).toBeUndefined();
    });
  });

  it("keeps no build whose image commit can't be read yet, and asks for its replay there on the tick that reads it (AFK-3847)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const w = await waiting();
    await onHub(async () => {
      w.hold();
      // The image is built at C, which afk's copy of the app doesn't have yet.
      const repo = w.product.repos[0];
      writeFileSync(path.join(repo.localPath, "README.md"), "C\n");
      await git(repo.localPath, "add", ".");
      await git(repo.localPath, ...AUTHOR, "commit", "-qm", "C");
      const c = await git(repo.localPath, "rev-parse", "HEAD");
      const deploy = await pinnedDeploy(w, w.b, c);
      await deploy.fetch();
      await w.evaluate("hub", deploy.d);
      await sweepReplays();
      expect(await w.at(c)).toBeUndefined();
      expect(await w.at(w.b)).toBeUndefined();
      await git(w.bare, "fetch", "-q", repo.localPath, "+main:main");
      await sweepReplays();
      expect((await w.at(c)).state).toBe("running");
      expect(await w.at(w.b)).toBeUndefined();
      w.release();
      await replaysSettled();
    });
  });

  it("asks for no pod and spawns no command for a replay ended before its runner registered its stop (AFK-4548)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const test = sandbox.test;
    for (const hub of [true, false]) {
      const w = await world();
      const pods = sandbox.pods.length;
      const copies = sandbox.copies.length;
      // Between runNext reading the row and replayOne registering its stop.
      sandbox.onJourney = async (id) => {
        if (id !== w.pays.id) return;
        sandbox.onJourney = null;
        const [r] = await db.replaysUnderWay(w.product.id);
        await endUnwanted(r, "ended by the test");
      };
      sandbox.hub = hub;
      try {
        expect(await w.ask()).toEqual([w.pays.ref]);
        await replaysSettled();
      } finally {
        if (sandbox.test === test) {
          sandbox.hub = false;
          sandbox.onJourney = null;
        }
      }
      expect(sandbox.pods.length).toBe(pods);
      expect(sandbox.copies.length).toBe(copies);
      expect(existsSync(path.join(w.tree, "given.txt"))).toBe(false);
      const [row] = await db.replaysAt([w.pays.id], [w.head]);
      expect(row).toMatchObject({ state: "failed", error: "ended by the test" });
    }
  });

  it("asks for no pod for a replay ended after its runner registered its stop, before it asked its place (AFK-10063)", async () => {
    sandbox.cameBack = { kind: "no-pages" };
    const test = sandbox.test;
    const w = await world();
    const pods = sandbox.pods.length;
    let release = () => {};
    const inside = new Promise<void>((r) => (sandbox.shellHold = { held: new Promise<void>((go) => (held = release = go)), inside: r }));
    sandbox.hub = true;
    try {
      expect(await w.ask()).toEqual([w.pays.ref]);
      await inside;
      const [r] = await db.replaysUnderWay(w.product.id);
      await endUnwanted(r, "ended by the test");
      release();
      await replaysSettled();
    } finally {
      release();
      if (sandbox.test === test) {
        sandbox.hub = false;
        sandbox.shellHold = null;
      }
    }
    expect(sandbox.pods.length).toBe(pods);
    const [row] = await db.replaysAt([w.pays.id], [w.head]);
    expect(row).toMatchObject({ state: "failed", error: "ended by the test" });
  });

  it("ends a replay whose result never came back lost, runs it once more five minutes on, and never a third time (AFK-6522)", async () => {
    sandbox.cameBack = null;
    const w = await world();
    await onHub(async () => {
      expect(await w.ask()).toEqual([w.pays.ref]);
      await replaysSettled();
    });
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "failed", lost: true, tries: 1 });
    // Not before five minutes have passed since it ended.
    expect(await askReplays({ product: w.product, repo: "app", git: w.bare, version: w.head }, Date.now() + 4 * 60_000)).toEqual([]);
    const later = Date.now() + 6 * 60_000;
    await onHub(async () => {
      expect(await askReplays({ product: w.product, repo: "app", git: w.bare, version: w.head }, later)).toEqual([w.pays.ref]);
      await replaysSettled();
    });
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "failed", lost: true, tries: 2, earlierError: expect.stringContaining("didn't come back from its cell") });
    expect(await askReplays({ product: w.product, repo: "app", git: w.bare, version: w.head }, later + 60 * 60_000)).toEqual([]);
    // A test that ran and failed is the journey's: never lost, never asked again.
    sandbox.cameBack = { kind: "failed", failedStep: "2. Pays", error: "the page closed" } as never;
    const failed = await world();
    await onHub(async () => {
      await failed.ask();
      await replaysSettled();
    });
    expect((await db.replaysAt([failed.pays.id], [failed.head]))[0]).toMatchObject({ state: "failed", lost: false, tries: 1 });
    expect(await askReplays({ product: failed.product, repo: "app", git: failed.bare, version: failed.head }, later)).toEqual([]);
  });

  it("fails, saying so, where nothing came back or the file names no copy:", async () => {
    sandbox.cameBack = null;
    const w = await world();
    await onHub(async () => {
      await w.ask();
      await replaysSettled();
    });
    expect((await db.replaysAt([w.pays.id], [w.head]))[0].error).toContain("its replay didn't come back from its cell");
    const pods = sandbox.pods.length;
    const bare = await world("E2E_BASE_URL", "");
    await onHub(async () => {
      await bare.ask();
      await replaysSettled();
    });
    expect((await db.replaysAt([bare.pays.id], [bare.head]))[0].error).toContain("names no copy:");
    expect(sandbox.pods.length).toBe(pods);
  });
});

describe("a replay pod's room (AFK-6039)", () => {
  const fast = parseChecks(CHECKS).checks[0];
  const decl = { slow: "sh e2e/pay.sh" } as Parameters<typeof podReplayCheck>[3];

  it("takes the copy's memory and CPU where it names them, and its fast check's where it doesn't", () => {
    const named = podReplayCheck(fast, { run: "serve", health: "/", memoryBytes: 8 * 1024 ** 3, cpuMillis: 2500 }, "E2E_BASE_URL", decl);
    expect([named.memoryBytes, named.cpuMillis]).toEqual([8 * 1024 ** 3, 2500]);
    const unnamed = podReplayCheck(fast, { run: "serve", health: "/", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", decl);
    expect([unnamed.memoryBytes, unnamed.cpuMillis]).toEqual([fast.memoryBytes, 1250]);
  });
});

describe("a replay pod's command (AFK-3703)", () => {
  const dir = () => {
    const d = path.join(sandbox.home, `pod-${Math.random().toString(36).slice(2)}`);
    mkdirSync(d, { recursive: true });
    return d;
  };
  // Each script runs as a group of its own, ended as it exits, so no stand-in copy outlives its test (AFK-12978).
  const run = runPodScript;
  // A port the OS hands out free, so a parallel test serving elsewhere never answers first.
  const freePort = async () => (await freePorts(1))[0];
  // The copy's port, picked again where another process took it before the copy bound it: podReplayRun then
  // refuses to start (exit 96), or the copy exits naming EADDRINUSE on it (exit 97) (AFK-10378).
  const runOnFreePort = (script: (port: number) => string, cwd: string) =>
    onFreePorts(1, async ([port]) => {
      const r = run(script(port), cwd);
      const named = r.out.includes(`127.0.0.1:${port}`);
      if (named && (r.code === 96 || (r.code === 97 && r.out.includes("EADDRINUSE")))) throw new PortTaken(r.out);
      return { ...r, port };
    });
  const serve = `node -e 'require("http").createServer((q, r) => r.end(q.url)).listen(process.env.PORT, "127.0.0.1")'`;
  // The stand-in copy listens within a fraction of a second, so these pods probe it every 0.1 s rather than production's 2 s (AFK-3620).
  const probeS = 0.1;

  it("probes its copy's health every 2 s", () => {
    expect(POD_COPY_PROBE_S).toBe(2);
    expect(podReplayRun({ run: serve, health: "/", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", "echo ran")).toContain("\n  sleep 2\ndone\n");
  });

  it("serves the copy, waits for its health, and runs the test against it with the reporter, exiting as the test does", async () => {
    const d = dir();
    const r = await runOnFreePort((port) => podReplayRun({ run: serve, health: "/api/version", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", `echo "test at $E2E_BASE_URL" && exit 3; echo`, port, 30, { everyS: probeS }, undefined, probeS), d);
    const { port } = r;
    expect(r.out).toContain(`[afk] the copy answers on http://127.0.0.1:${port}`);
    expect(r.out).toContain(`test at http://127.0.0.1:${port}`);
    expect(r.code).toBe(3);
    // The copy it served is gone once the run returns (AFK-12978).
    expect(await servesNothing(port)).toBe(true);
  });

  it("says its memory peak as it rises and once more as it exits, keeping the test's exit (AFK-4230)", async () => {
    const d = dir();
    const peak = path.join(d, "memory.peak");
    writeFileSync(peak, "104857600\n");
    const meter = { limitBytes: 1024 ** 3, files: [path.join(d, "absent"), peak], everyS: 0.1 };
    // The test grows past a sixteenth of the limit while the meter watches, then exits 3.
    const test = `sh -c 'sleep 0.3; echo 209715200 > ${peak}; sleep 0.6; echo 230686720 > ${peak}; exit 3'`;
    const r = await runOnFreePort((port) => podReplayRun({ run: serve, health: "/", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", test, port, 30, meter, undefined, probeS), d);
    expect(r.code).toBe(3);
    const said = r.out.split("\n").filter((l) => l.startsWith("[afk] memory peak:"));
    expect(said[0]).toBe("[afk] memory peak: 104857600");
    expect(said).toContain("[afk] memory peak: 209715200");
    // 220 MiB is under a sixteenth past the last: only the exit says it.
    expect(said.at(-1)).toBe("[afk] memory peak: 230686720");
    expect(said.filter((l) => l.endsWith("230686720"))).toHaveLength(1);
    expect(peakOf(r.out)).toBe(230686720);
  });

  it("says no peak where its cgroup keeps none, and runs as ever", async () => {
    const d = dir();
    const r = await runOnFreePort((port) => podReplayRun({ run: serve, health: "/", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", "echo ran", port, 30, { files: [path.join(d, "absent")] }, undefined, probeS), d);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ran");
    expect(peakOf(r.out)).toBeNull();
  });

  it("refuses to start where something already serves on the copy's port", async () => {
    const port = await freePort();
    // Another server on the port, a process of its own, stopped as the script ends.
    const listening = `node -e 'fetch(process.argv[1]).then(() => process.exit(0), () => process.exit(1))' http://127.0.0.1:${port}/`;
    const other = `PORT=${port} ${serve} & other=$!; trap 'kill $other' EXIT; for i in $(seq 100); do ${listening} && break; sleep 0.05; done\n`;
    const r = run(other + podReplayRun({ run: "echo started", health: "/", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", "echo never", port, 30), dir());
    expect(r.code).toBe(96);
    expect(r.out).toContain("something already serves on");
    expect(r.out).not.toContain("never");
    expect(await servesNothing(port)).toBe(true);
  });

  it("says so, with the copy's own lines, where the copy exits before it serves", async () => {
    const r = await runOnFreePort((port) => podReplayRun({ run: "echo no build here; exit 1", health: "/", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", "echo never", port, 30, undefined, undefined, probeS), dir());
    expect(r.code).toBe(97);
    expect(r.out).toContain("[afk] the copy exited before it served:");
    expect(r.out).toContain("no build here");
    expect(r.out).not.toContain("never");
  });

  it("times its wait by the clock, so a probe slower than its sleep still ends the wait on time, saying how far the copy got (AFK-4890)", async () => {
    const d = dir();
    // A curl whose health probe hangs 2 s, as one against a copy that listens and doesn't answer.
    mkdirSync(path.join(d, "bin"));
    writeFileSync(path.join(d, "bin", "curl"), `#!/bin/sh\ncase "$*" in *slow*) sleep 2 ;; esac\nexit 7\n`, { mode: 0o755 });
    const started = Date.now();
    const r = await runOnFreePort((port) => `PATH="${d}/bin:$PATH"\n` + podReplayRun({ run: "echo still building; exec sleep 30", health: "/slow", memoryBytes: null, cpuMillis: null }, "E2E_BASE_URL", "echo never", port, 5, undefined, 1, 1), d);
    // Counted by its sleeps alone the wait would take six probes and five sleeps, 17 s; by the clock it takes two probes and a sleep, 5 s.
    // The first probe ends 2 s in, so a load that slows the pod by up to 3 s still finds it before its deadline, to say how far it got.
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(r.code).toBe(98);
    expect(r.out).toMatch(/the copy didn't answer within 5s, after \d+s:/);
    expect(r.out).toMatch(/\[afk\] the copy hasn't answered after [2-5]s; its last line: still building/);
    expect(r.out).not.toContain("never");
  });
});

describe("a replay's steps, timed and judged against Q2 (AFK-4637)", () => {
  const WAITING = "    waiting:\n      - The card reader answers\n";
  // As a cell's compose timed them, in a run that took 18 s.
  const TIMED = {
    kind: "no-pages",
    timed: [
      { title: "Opens the bill", ms: 600 },
      { title: "Pays", ms: 3000 },
      { title: "Prints the receipt", ms: 400 },
      { title: "The card reader answers", ms: 14_000 },
    ],
  };
  beforeEach(() => {
    sandbox.hub = true;
  });
  afterEach(() => {
    sandbox.hub = false;
    sandbox.q2 = null;
    sandbox.told = [];
  });

  it("keeps each step's time, from its start to the next's and the last to the run's end, marking the steps waiting: names", async () => {
    sandbox.cameBack = TIMED;
    const w = await world("E2E_BASE_URL", COPY, WAITING);
    await w.ask();
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({
      state: "passed",
      targetMs: null,
      steps: [
        { title: "Opens the bill", ms: 600, waiting: false },
        { title: "Pays", ms: 3000, waiting: false },
        { title: "Prints the receipt", ms: 400, waiting: false },
        { title: "The card reader answers", ms: 14_000, waiting: true },
      ],
    });
    // No register signs Q2: nothing is judged, and nobody is told.
    expect(sandbox.told).toEqual([]);
  });

  it("keeps the Q2 target its accepted register signs, and tells the tech lead once of a step over it, leaving the waiting step unjudged", async () => {
    sandbox.cameBack = TIMED;
    sandbox.q2 = 2000;
    const w = await world("E2E_BASE_URL", COPY, WAITING);
    await w.ask();
    await replaysSettled();
    const [row] = await db.replaysAt([w.pays.id], [w.head]);
    expect(row).toMatchObject({ state: "passed", targetMs: 2000 });
    expect(sandbox.told).toHaveLength(1);
    const [told] = sandbox.told;
    expect(told.to).toEqual({ productId: w.product.id, job: "tech_lead" });
    expect(told.key).toBe(`replay-slow:${row.id}`);
    expect(told.said.message).toContain(`A replay of ${w.pays.ref} against ${w.head.slice(0, 7)}, on ${copyPlace(w.head)}, passed, but one step took longer than the 2 s Q2 target`);
    expect(told.said.message).toContain("- 2. Pays: 3 s, over the 2 s target");
    expect(told.said.message).not.toContain("The card reader answers");
    expect(told.said.event).toEqual({
      type: "replay_slow",
      payload: { ref: w.pays.ref, sha: w.head, steps: [{ n: 2, title: "Pays", ms: 3000 }], targetMs: 2000, told: { kind: "replay-slow", replay: row.id, at: expect.any(String) } },
    });
    // The tell is stamped on the replay, as its event's stamp says (AFK-6238).
    expect((await db.replaysAt([w.pays.id], [w.head]))[0].toldAt).toBe((told.said.event.payload as { told: { at: string } }).told.at);
  });

  it("judges the steps that come back from a cell on a hub, as its compose timed them", async () => {
    sandbox.cameBack = { kind: "no-pages", timed: [{ title: "Opens the bill", ms: 2500 }, { title: "The card reader answers", ms: 9000 }] };
    sandbox.q2 = 2000;
    const w = await world("E2E_BASE_URL", COPY, WAITING);
    await w.ask();
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({
      state: "passed",
      steps: [
        { title: "Opens the bill", ms: 2500, waiting: false },
        { title: "The card reader answers", ms: 9000, waiting: true },
      ],
      targetMs: 2000,
    });
    expect(sandbox.told.map((t) => t.said.message)).toEqual([expect.stringContaining("- 1. Opens the bill: 2.5 s, over the 2 s target")]);
  });

  it("tells nobody where every judged step is within the target", async () => {
    sandbox.cameBack = TIMED;
    sandbox.q2 = 3000;
    const w = await world("E2E_BASE_URL", COPY, WAITING);
    await w.ask();
    await replaysSettled();
    expect((await db.replaysAt([w.pays.id], [w.head]))[0]).toMatchObject({ state: "passed", targetMs: 3000 });
    expect(sandbox.told).toEqual([]);
  });
});

describe("a step that stays slow tells once a day (AFK-6238)", () => {
  const timed = (pays: number, prints = 400) => ({
    kind: "no-pages",
    timed: [
      { title: "Opens the bill", ms: 600 },
      { title: "Pays", ms: pays },
      { title: "Prints the receipt", ms: prints },
    ],
  });
  beforeEach(() => {
    sandbox.hub = true;
    sandbox.q2 = 2000;
  });
  afterEach(() => {
    sandbox.hub = false;
    sandbox.q2 = null;
    sandbox.told = [];
  });

  /** A new commit on the bare repo's main, with the same tree: another version to replay. */
  const commit = async (bare: string, n: number) => {
    const sha = await git(bare, ...AUTHOR, "commit-tree", "main^{tree}", "-p", "main", "-m", `version ${n}`);
    await git(bare, "update-ref", "refs/heads/main", sha);
    return sha;
  };
  /** Replay the journey at a new version, as a cell timed it. */
  const replayAt = async (w: Awaited<ReturnType<typeof world>>, n: number, cameBack: unknown) => {
    sandbox.cameBack = cameBack;
    const sha = await commit(w.bare, n);
    await askReplays({ product: w.product, repo: "app", git: w.bare, version: sha });
    await replaysSettled();
    return (await db.replaysAt([w.pays.id], [sha]))[0];
  };
  const toldOf = (i: number) => (sandbox.told[i].said.event.payload as { told: Extract<import("./told-stamp").ToldStamp, { kind: "replay-slow" }> }).told;
  /** Move a replay's tell back by `ms`, as if it was told then. */
  const toldAgo = async (id: string, at: string, ms: number) => {
    await db.unclaimRoundTold(id, at);
    await db.stampRoundTold(id, new Date(Date.parse(at) - ms).toISOString());
  };

  it("tells once across three replays at three versions with the same step over target", async () => {
    const w = await world();
    const rows = [await replayAt(w, 1, timed(3000)), await replayAt(w, 2, timed(3200)), await replayAt(w, 3, timed(2900))];
    expect(rows.map((r) => r.state)).toEqual(["passed", "passed", "passed"]);
    expect(sandbox.told).toHaveLength(1);
    expect(sandbox.told[0].key).toBe(`replay-slow:${rows[0].id}`);
    // Only the replay that told carries the stamp; the gate still reads every replay's steps and target.
    expect(rows.map((r) => !!r.toldAt)).toEqual([true, false, false]);
    expect(rows[2]).toMatchObject({ targetMs: 2000, steps: expect.arrayContaining([expect.objectContaining({ title: "Pays", ms: 2900 })]) });
  });

  it("tells again a day after the last tell, while the step stays slow", async () => {
    const w = await world();
    const first = await replayAt(w, 1, timed(3000));
    await replayAt(w, 2, timed(3000));
    expect(sandbox.told).toHaveLength(1);
    await toldAgo(first.id, toldOf(0).at, 24 * 60 * 60 * 1000 + 60_000);
    const fourth = await replayAt(w, 3, timed(3000));
    expect(sandbox.told).toHaveLength(2);
    expect(sandbox.told[1].key).toBe(`replay-slow:${fourth.id}`);
  });

  it("tells where a step the last tell didn't name is over target, and holds the next as that tell's", async () => {
    const w = await world();
    await replayAt(w, 1, timed(3000));
    // The step clears and comes back inside the day: nothing new.
    await replayAt(w, 2, timed(1500));
    await replayAt(w, 3, timed(3000));
    expect(sandbox.told).toHaveLength(1);
    const second = await replayAt(w, 4, timed(3000, 2500));
    expect(sandbox.told).toHaveLength(2);
    expect(sandbox.told[1].said.message).toContain("- 3. Prints the receipt: 2.5 s, over the 2 s target");
    expect(toldOf(1).replay).toBe(second.id);
    // That tell named both, so the next with either or both says nothing.
    await replayAt(w, 5, timed(3000, 2500));
    await replayAt(w, 6, timed(1000, 2500));
    expect(sandbox.told).toHaveLength(2);
  });

  it("tells at the next replay where the lost-tells sweep put back a tell no session heard", async () => {
    const { putBackStamp } = await import("./lost-tells");
    const w = await world();
    const first = await replayAt(w, 1, timed(3000));
    expect(sandbox.told).toHaveLength(1);
    // The session the words woke ended before hearing them: the sweep puts the stamp back from the event.
    expect(await putBackStamp(w.product.id, toldOf(0))).toBe(1);
    expect((await db.replaysAt([w.pays.id], [first.sha]))[0].toldAt).toBeNull();
    // Put back once only: a stamp that no longer reads this tell's is left alone.
    expect(await putBackStamp(w.product.id, toldOf(0))).toBe(0);
    await replayAt(w, 2, timed(3000));
    expect(sandbox.told).toHaveLength(2);
  });
});

describe("simulator and terminal journeys, replayed as their recording runs (AFK-4638)", () => {
  // Fixture's terminal journey, as the tier's seed declares it, and a till's simulator journey through its Mac journey check.
  const CLI = (ref: string) =>
    `journeys:\n  ${ref}:\n    test: { file: e2e/cli.spec.js, name: a person keeps a list from the terminal }\n    fast: journeys\n    slow: . e2e/cli-journey.sh\n    surfaces: [{ kind: terminal, name: Terminal }]\n    waiting:\n      - bin/fixture-cli done 1\n`;
  const TILL = (ref: string) =>
    `journeys:\n  ${ref}:\n    test: { file: e2e/till.spec.ts, name: a barista takes an order }\n    fast: till\n    slow: npx playwright test e2e/till.spec.ts\n    surfaces: [{ kind: simulator, name: Till }]\n`;
  const CLI_CHECKS = "checks:\n  journeys:\n    image: mcr.microsoft.com/playwright:v1.64.1-noble\n    run: npx playwright test -c e2e\n    timeout: 10m\n    memory: 2g\n";
  const TILL_CHECKS = "checks:\n  till:\n    where: mac\n    mac: { kind: journey, scheme: Till, project: Till.xcodeproj, device: iPad (A16) }\n    run: npx playwright test\n    timeout: 20m\n";
  // What the person typed, each command's start on the run's clock, and its output: 2.6 s for the second, over a 2 s target.
  const command = (at: number, text: string) => ({ kind: "command" as const, at, text, step: true });
  const output = (at: number, data: string) => ({ kind: "output" as const, at, data });
  const TERMINAL = {
    events: [
      command(5_000, "bin/fixture-cli add oat milk"),
      output(5_100, "added 1. oat milk\r\n"),
      command(5_200, "bin/fixture-cli add a flat white"),
      output(7_700, "added 2. a flat white\r\n"),
      command(7_800, "bin/fixture-cli list"),
      output(7_900, " 1. oat milk\r\n 2. a flat white\r\n"),
      command(8_000, "bin/fixture-cli done 1"),
      output(11_000, "done 1. oat milk\r\n"),
      command(11_100, "bin/fixture-cli list"),
      output(11_400, " 2. a flat white\r\n"),
    ],
    clockOffsetMs: null,
    exchanges: new Map<number, number>(),
  };

  async function surfaceWorld(journeys: (ref: string) => string, checks: string) {
    const p = await db.createProduct(`replay ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "app");
    mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
    const product = (await db.getProduct(p.id))!;
    const journey = await db.addJourney({ productId: product.id, title: "A person keeps a list", roles: ["Person"], why: "Lists." });
    writeFileSync(path.join(repo.localPath, ".afk/journeys.yaml"), journeys(journey.ref));
    writeFileSync(path.join(repo.localPath, ".afk/checks.yaml"), checks);
    const bare = bareRepoPath(product.slug, "app");
    const head = await firstCommit(repo.localPath, bare, "Declare the journey");
    await prepareBare(bare, repo.localPath);
    await db.completeJourneys(product.id, [journey.ref]);
    return { product, journey, head, ask: () => askReplays({ product, repo: "app", git: bare, version: head }) };
  }

  /** What lets a checkShell() held now go on: a case that fails lets it go too, so no other's replaysSettled waits on it. */
  let shellGo = () => {};
  afterEach(() => {
    shellGo();
    sandbox.shellHold = null;
    sandbox.hub = false;
    sandbox.q2 = null;
    sandbox.told = [];
    sandbox.pods = [];
    sandbox.copies = [];
    sandbox.cameBack = null;
    sandbox.read = undefined;
    sandbox.chunks = undefined;
    sandbox.recordState = "passed";
    sandbox.run = null;
  });

  it("names where each surface replays", () => {
    expect(replayPlace({ surfaces: [{ kind: "simulator", name: "Till" }] }, "a".repeat(40), true)).toBe("its Mac journey check");
    expect(replayPlace({ surfaces: [{ kind: "terminal", name: "Terminal" }] }, "a".repeat(40), true)).toBe("a terminal in its cell");
    expect(replayPlace({ surfaces: [{ kind: "terminal", name: "Terminal" }] }, "a".repeat(40), false)).toBe("a terminal in a container");
    expect(replayPlace({ surfaces: [{ kind: "browser", name: "Desk" }] }, "a".repeat(40), true)).toBe(copyPlace("a".repeat(40)));
  });

  it("replays Fixture's terminal journey from its cell at the commit, with no copy, timing each command on the run's clock and holding a step over Q2", async () => {
    sandbox.hub = true;
    sandbox.q2 = 2000;
    sandbox.cameBack = { kind: "read" };
    sandbox.read = { blob: null, terminal: TERMINAL, exchanges: [] };
    const w = await surfaceWorld(CLI, CLI_CHECKS);
    expect(await w.ask()).toEqual([w.journey.ref]);
    await replaysSettled();
    // The recording's own slow run: the command as it is, under a pty, no kit, no copy, at the version.
    expect(sandbox.copies).toEqual([]);
    expect(sandbox.pods).toEqual([
      expect.objectContaining({ sha: w.head, check: expect.objectContaining({ run: ". e2e/cli-journey.sh", timeoutMs: 30 * 60_000 }), mounts: expect.objectContaining({ kit: null }), surfaces: { terminal: true, http: false, browser: false } }),
    ]);
    const row = (await db.replaysAt([w.journey.id], [w.head]))[0];
    expect(row).toMatchObject({
      state: "passed",
      place: "a terminal in its cell",
      targetMs: 2000,
      steps: [
        { title: "bin/fixture-cli add oat milk", ms: 200, waiting: false },
        { title: "bin/fixture-cli add a flat white", ms: 2600, waiting: false },
        { title: "bin/fixture-cli list", ms: 200, waiting: false },
        { title: "bin/fixture-cli done 1", ms: 3100, waiting: true },
        { title: "bin/fixture-cli list", ms: 300, waiting: false },
      ],
    });
    // Over the target, the waiting step left unjudged: `journeys-replayed` holds it, and Q2's owner is told.
    const { overTarget } = await import("./delivery/journeys-gates");
    expect(overTarget(row.steps, row.targetMs).map((s) => s.n)).toEqual([2]);
    expect(sandbox.told.map((t) => t.said.message)).toEqual([expect.stringContaining("- 2. bin/fixture-cli add a flat white: 2.6 s, over the 2 s target")]);
  });

  it("asks for no pod for a terminal replay ended after its runner registered its stop, before it asked its place (AFK-10063)", async () => {
    sandbox.hub = true;
    sandbox.cameBack = { kind: "read" };
    sandbox.read = { blob: null, terminal: TERMINAL, exchanges: [] };
    const test = sandbox.test;
    const w = await surfaceWorld(CLI, CLI_CHECKS);
    const pods = sandbox.pods.length;
    let release = () => {};
    const inside = new Promise<void>((r) => (sandbox.shellHold = { held: new Promise<void>((go) => (shellGo = release = go)), inside: r }));
    try {
      expect(await w.ask()).toEqual([w.journey.ref]);
      await inside;
      const [r] = await db.replaysUnderWay(w.product.id);
      await endUnwanted(r, "ended by the test");
      release();
      await replaysSettled();
    } finally {
      release();
      if (sandbox.test === test) sandbox.shellHold = null;
    }
    expect(sandbox.pods.length).toBe(pods);
    expect((await db.replaysAt([w.journey.id], [w.head]))[0]).toMatchObject({ state: "failed", error: "ended by the test" });
  });

  it("times a terminal's steps by the runner's own names where it names them, on a Mac's container too", async () => {
    sandbox.q2 = 2000;
    sandbox.chunks = [];
    sandbox.run = {
      status: "passed",
      workerIndex: 0,
      startTime: 1_000,
      duration: 4_000,
      steps: [step("Adds two things"), step("Ticks one off")].map((s, i) => ({ ...s, at: 1_000 + i * 1_500 })),
      stepsCut: 0,
      errors: [],
    };
    const w = await surfaceWorld(CLI, CLI_CHECKS);
    await w.ask();
    await replaysSettled();
    expect((await db.replaysAt([w.journey.id], [w.head]))[0]).toMatchObject({
      state: "passed",
      place: "a terminal in a container",
      steps: [
        { title: "Adds two things", ms: 1500, waiting: false },
        { title: "Ticks one off", ms: 2500, waiting: false },
      ],
    });
    expect(sandbox.told.map((t) => t.said.message)).toEqual([expect.stringContaining("- 2. Ticks one off: 2.5 s, over the 2 s target")]);
  });

  it("fails a terminal replay that exited other than 0, naming the last command it ran", async () => {
    sandbox.hub = true;
    sandbox.recordState = "failed";
    sandbox.cameBack = { kind: "read" };
    sandbox.read = { blob: null, terminal: { ...TERMINAL, events: TERMINAL.events.slice(0, 4) }, exchanges: [] };
    const w = await surfaceWorld(CLI, CLI_CHECKS);
    await w.ask();
    await replaysSettled();
    expect((await db.replaysAt([w.journey.id], [w.head]))[0]).toMatchObject({ state: "failed", failedStep: "2. bin/fixture-cli add a flat white" });
  });

  it("replays a simulator journey through its Mac journey check at the commit, and judges the steps its job timed", async () => {
    sandbox.hub = true;
    sandbox.q2 = 2000;
    sandbox.cameBack = { kind: "recorded", durationMs: 9_000, steps: [{ title: "Rings up a flat white", offsetMs: 0 }, { title: "Takes the card", offsetMs: 3_000 }], taps: 4, timed: [{ title: "Rings up a flat white", ms: 900 }, { title: "Takes the card", ms: 4_200 }] };
    const w = await surfaceWorld(TILL, TILL_CHECKS);
    expect(await w.ask()).toEqual([w.journey.ref]);
    await replaysSettled();
    expect(sandbox.copies).toEqual([]);
    expect(sandbox.pods).toEqual([
      expect.objectContaining({ sha: w.head, check: expect.objectContaining({ run: expect.stringMatching(/^npx playwright test e2e\/till\.spec\.ts --reporter=/) }), mounts: expect.objectContaining({ kit: null, labels: { browser: null, simulator: "Till · iPad (A16)" } }) }),
    ]);
    expect((await db.replaysAt([w.journey.id], [w.head]))[0]).toMatchObject({
      state: "passed",
      place: "its Mac journey check",
      targetMs: 2000,
      steps: [
        { title: "Rings up a flat white", ms: 900, waiting: false },
        { title: "Takes the card", ms: 4200, waiting: false },
      ],
    });
    expect(sandbox.told.map((t) => t.said.message)).toEqual([expect.stringContaining("- 2. Takes the card: 4.2 s, over the 2 s target")]);
  });

  it("ends what the infrastructure lost lost, as a browser's replay does: nothing back from the Mac, a test that never ran, a terminal's output not read back, a run afk's error ended (AFK-6081)", async () => {
    sandbox.hub = true;
    const lost = async (journeys: (ref: string) => string, checks: string) => {
      const w = await surfaceWorld(journeys, checks);
      await w.ask();
      await replaysSettled();
      return (await db.replaysAt([w.journey.id], [w.head]))[0];
    };
    sandbox.cameBack = null;
    expect(await lost(TILL, TILL_CHECKS)).toMatchObject({ state: "failed", lost: true, failedStep: null, error: expect.stringContaining("didn't come back from its Mac") });
    sandbox.cameBack = { kind: "no-run" };
    expect(await lost(TILL, TILL_CHECKS)).toMatchObject({ state: "failed", lost: true, error: expect.stringContaining("never ran") });
    sandbox.cameBack = { kind: "read" };
    sandbox.read = null;
    expect(await lost(CLI, CLI_CHECKS)).toMatchObject({ state: "failed", lost: true, error: expect.stringContaining("terminal's output didn't come back") });
    sandbox.read = undefined;
    sandbox.refusals = ["the cell agent went away"];
    expect(await lost(CLI, CLI_CHECKS)).toMatchObject({ state: "failed", lost: true, error: expect.stringContaining("the cell agent went away") });
    // A test that ran and failed is the journey's.
    sandbox.cameBack = { kind: "failed", failedStep: "2. Takes the card", error: "the card was declined" };
    expect(await lost(TILL, TILL_CHECKS)).toMatchObject({ state: "failed", lost: false, failedStep: "2. Takes the card" });
  });

  it("fails a simulator replay whose Mac sent back no times, or no simulator, or whose fast check isn't a Mac journey check", async () => {
    sandbox.hub = true;
    sandbox.cameBack = { kind: "recorded", durationMs: 9_000, steps: [], taps: 0 };
    const old = await surfaceWorld(TILL, TILL_CHECKS);
    await old.ask();
    await replaysSettled();
    expect((await db.replaysAt([old.journey.id], [old.head]))[0]).toMatchObject({ state: "failed", error: expect.stringContaining("sent back no step times") });

    sandbox.cameBack = { kind: "no-simulator" };
    const none = await surfaceWorld(TILL, TILL_CHECKS);
    await none.ask();
    await replaysSettled();
    expect((await db.replaysAt([none.journey.id], [none.head]))[0]).toMatchObject({ state: "failed", error: "its run on the Mac left no recording of the simulator" });

    sandbox.pods = [];
    const image = await surfaceWorld(TILL, CLI_CHECKS.replace("journeys:", "till:"));
    await image.ask();
    await replaysSettled();
    expect(sandbox.pods).toEqual([]);
    expect((await db.replaysAt([image.journey.id], [image.head]))[0]).toMatchObject({ state: "failed", error: expect.stringContaining("isn't a Mac journey check") });
  });
});
