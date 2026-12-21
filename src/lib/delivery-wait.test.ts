import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryTargetSpec, HelmTargetSpec, KubernetesTargetSpec, TerraformJobTargetSpec, TerraformTargetSpec } from "./domain/releases";
import type { TodoAwait } from "./domain/todos";
import type { HarnessTool, TextTool } from "./harness-tool";
import type { JourneyWorld } from "./todo-journey";
import { conditionWorld } from "./condition-world.fixture";

/**
 * A wait on a delivery (AFK-1650), on real git: a Do's `wait_for` and a
 * todo's own `wait`, refused where the target already carries the commit,
 * met by the park sweep (or lifted by the await sweep) once the newest
 * delivered delivery carries it — through the target's own repo, the pin
 * file of the code it runs (AFK-1049), or the values naming its images'
 * commits (AFK-1080) — and left standing by an older commit, a failed
 * delivery or a delivery to another target.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-wait-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/clients")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/needs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/range-reviews")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { productTools } = await import("./harness-mcp");
const { parkSweep } = await import("./park-sweep");
const { sweepAwaits } = await import("./await-sweep");
const { readDeliveryWait } = await import("./delivery-wait");
const { placeCarries } = await import("./place-carries");
const { platformJourneyWorld, readJourneyReleased } = await import("./todo-journey");
const { readMove, readReleases } = await import("./releases-read");
const { carriesReady } = await import("./carries-kept");
const { KEPT_WAIT_MS } = await import("./releases-kept");
const { waitLabel } = await import("./wait-kinds");
const { sayAwait } = await import("./awaits");
const { restRevivalMessage } = await import("./wakes");
const { impossibleWaits } = await import("./park-stuck");
const { columnFor, restsOver, waitChainsFor } = await import("./activity");
const { heldCardLine, queuedLead } = await import("./answers-queued");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * The three empty repos every world starts from, and their bare mirrors, made
 * once a file and copied into each world, since each git spawn can stall
 * several-fold in a check pod (AFK-4700, as AFK-4701 did). Each world is still
 * a product of its own, with its own slug and so its own bare repos under the
 * shared GIT_ROOT (AFK-4132), and a case's retry copies them afresh (AFK-5183).
 */
const REPOS = ["infra", "app", "deploy"] as const;
const start = path.join(sandbox.home, "start");
beforeAll(async () => {
  for (const name of REPOS) {
    mkdirSync(path.join(start, name), { recursive: true });
    git(path.join(start, name), "init", "-q", "-b", "main");
    git(start, "init", "--quiet", "--bare", "--ref-format=files", `${name}.git`);
    await prepareBare(path.join(start, `${name}.git`), path.join(start, name));
  }
});

beforeEach(async () => {
  for (const t of await db.listOpenOnActivity()) await db.setTodoOnActivity(BY_PLATFORM, t.id, false);
});

let clock = Date.parse("2026-10-20T12:00:00Z");

/**
 * A product of three repos: `infra`, delivered to `prd` itself; `deploy`,
 * whose `hub` runs `app`'s code at the commit `app.commit` names; and
 * `stg`, which rolls out `deploy` and takes `app`'s image at the commit
 * `values/stg.yaml` names; and `helm`, a hub chart run in `deploy` from
 * `app`'s script at `app.commit`, with `app`'s image at the commit
 * `hub/release.json` names (AFK-1912). A Do on a todo of it, ready to park.
 */
async function world() {
  const p = await db.createProduct(`delivery wait ${Math.random().toString(36).slice(2)}`);
  const repos: Record<string, string> = {};
  for (const name of REPOS) {
    const repo = await db.createProductRepo(p.id, name);
    cpSync(path.join(start, name), repo.localPath, { recursive: true });
    repos[name] = repo.localPath;
  }
  const product = (await db.getProduct(p.id))!;
  for (const name of REPOS) {
    cpSync(path.join(start, `${name}.git`), bareRepoPath(product.slug, name), { recursive: true });
    writeFileSync(path.join(bareRepoPath(product.slug, name), "objects", "info", "alternates"), `${path.join(repos[name], ".git", "objects")}\n`);
  }
  /**
   * Commit `text` to `file` (or each of several files with its own text) on a
   * repo's main, as the lander would: one fast-import on the checkout's own
   * main, which a case may reset, and the mirror's main moved to it by its
   * ref file, since the mirror borrows the checkout's objects and is made
   * with files refs, so its ref file is git's answer. So the mirror already
   * matches its checkout, and no fetch is spawned to make it (AFK-4700,
   * AFK-7552). The checkout's files are left as they were, since nothing
   * reads them.
   */
  const landed = new Set<string>();
  const land = async (repo: string, file: string | Record<string, string>, text = ""): Promise<string> => {
    const files = typeof file === "string" ? { [file]: text } : file;
    const [first, firstText] = Object.entries(files)[0];
    const cwd = repos[repo];
    const data = (t: string) => `data ${Buffer.byteLength(t)}\n${t}\n`;
    const born = landed.has(repo);
    landed.add(repo);
    const at = Math.floor(Date.now() / 1000);
    const marks = path.join(cwd, ".git", "landed-marks");
    const stream = `commit refs/heads/main\nmark :1\ncommitter session <s@afk.invalid> ${at} +0000\n${data(`${first}: ${firstText.trim()}`)}${born ? "from refs/heads/main^0\n" : ""}${Object.entries(files).map(([f, t]) => `M 100644 inline ${f}\n${data(t)}`).join("")}\n`;
    execFileSync("git", ["fast-import", "--quiet", `--export-marks=${marks}`], { cwd, input: stream });
    const sha = readFileSync(marks, "utf8").trim().split(" ")[1];
    writeFileSync(path.join(bareRepoPath(product.slug, repo), "refs", "heads", "main"), `${sha}\n`);
    return sha;
  };
  const token = path.join(sandbox.home, "tfc-token");
  writeFileSync(token, "a-tfc-token-for-the-stub");
  const prd: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `prd-${product.slug}`, repo: "infra", directory: ".", credential: token, config: null, health: null };
  const hub: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", namespace: "afk-hub", credential: null, health: null, source: { repo: "app", pin: "app.commit" } };
  const stg = {
    kind: "kubernetes",
    pointer: { repo: "deploy", branch: "stg" },
    sync: { by: "afk", context: "colima", namespace: "stg", credential: null },
    registry: null,
    config: null,
    migrations: null,
    health: null,
    images: { repo: "app", from: { web: "values/stg.yaml#web.tag", worker: "values/stg.yaml#worker.tag" } },
    platform: "linux/arm64",
  } satisfies KubernetesTargetSpec;
  const helm: HelmTargetSpec = {
    kind: "helm",
    repo: "deploy",
    script: "deploy/hub/install.sh hub",
    context: "colima",
    credential: null,
    health: null,
    source: { repo: "app", pin: "app.commit" },
    images: { repo: "app", from: { hub: "hub/release.json#commit" } },
  };
  for (const [name, spec] of [["prd", prd], ["hub", hub], ["stg", stg], ["helm", helm]] as [string, DeliveryTargetSpec][]) await db.putDeliveryTarget(product.id, name, spec);

  /** A delivery to `target` of `version`, ended as `state`. */
  const deliver = async (target: string, version: string, state: "delivered" | "failed" = "delivered") => {
    const d = await db.recordEvaluation({ productId: product.id, target, version, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
    clock += 60_000;
    await db.updateDelivery(d.id, { state, finishedAt: new Date(clock).toISOString() });
  };

  const todo = await db.createTodo(product.id, "Prove the release", { creator: "agent" });
  await db.setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const doRow = await db.createSession("todo", todo.id, "Do", "do");
  await db.appendSessionEvent(doRow.id, "session_ended", { by: "finished" });
  const hooks = { finish: vi.fn(), speaker: () => null, holdsCard: true as const };
  const tools: HarnessTool[] = await productTools(product.id, doRow.id, todo.id, { hooks });
  const tool = (name: string) => tools.find((t) => t.name === name) as TextTool;
  const waitFor = (delivery: Record<string, string>) => Promise.resolve().then(() => tool("wait_for").run({ delivery, why: "the release" } as never));
  return { product, todo, hooks, land, deliver, tool, waitFor };
}

/** The park sweep over the real delivery read, with a scripted rest of the world. */
const sweepWorld = {
  liveTodoIds: async () => new Set<string>(),
  healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
  healthCarries: async () => false,
  conditions: conditionWorld({
    delivered: async (todo, wait) => {
      const read = await readDeliveryWait((await db.getProduct(todo.productId))!, wait);
      return read.state === "met" ? read.delivery : null;
    },
  }),
  surface: async () => true,
  nudge: () => {},
  deliverHeld: () => {},
};

describe("a Do's wait on a delivery", () => {
  it("is refused with carry on now where the target already carries the commit", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    await w.deliver("prd", c2);
    await expect(w.waitFor({ target: "prd", repo: "infra", commit: c1.slice(0, 7) })).rejects.toThrow(
      new RegExp(`^prd already carries infra ${c1.slice(0, 7)}: its delivery of ${c2.slice(0, 7)} finished .* — carry on now$`),
    );
    expect(w.hooks.finish).not.toHaveBeenCalled();
  });

  it("refuses a target that isn't the product's, one that takes none of the repo, and a commit off main", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    await expect(w.waitFor({ target: "dev", repo: "infra", commit: c1 })).rejects.toThrow(/has no delivery target dev/);
    await expect(w.waitFor({ target: "prd", repo: "app", commit: c1 })).rejects.toThrow(/prd takes no commit of app: it runs infra/);
    await expect(w.waitFor({ target: "prd", repo: "infra", commit: "0000000" })).rejects.toThrow(/0000000 isn't a commit on infra's main/);
    await expect(w.waitFor({ target: "prd", repo: "infra", commit: c1, by: "NOPE-1" })).rejects.toThrow(/no todo NOPE-1/);
  });

  it("refuses a `by` on a todo outside the session's reach, as read_todo does (AFK-1724)", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const elsewhere = await db.createClient(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await db.createProduct(`Theirs ${Math.random().toString(36).slice(2)}`, { clientId: elsewhere.id });
    const carrier = await db.createTodo(theirs.id, "Deliver their prd", { creator: "agent" });
    const refused = w.waitFor({ target: "prd", repo: "infra", commit: c1, by: carrier.ref });
    await expect(refused).rejects.toThrow(new RegExp(`todo ${carrier.ref} is outside what this session may read`));
    // As read_todo refuses it, so the wait tells a session nothing read_todo wouldn't.
    await expect(Promise.resolve().then(() => w.tool("read_todo").run({ todo_id: carrier.ref } as never))).rejects.toThrow(/outside what this session may read/);
    expect((await db.getTodo(w.todo.id))!.waitOn).toBeNull();
    // A todo's own wait is held to the same reach.
    const later = await db.createTodo(w.product.id, "Check prd after their release", { creator: "agent" });
    const update = w.tool("update_todo").run({ todo_id: later.ref, wait: { delivery: { target: "prd", repo: "infra", commit: c1, by: carrier.ref } } } as never);
    await expect(Promise.resolve().then(() => update)).rejects.toThrow(/outside what this session may read/);
    expect((await db.getTodo(later.id))!.awaits).toBeNull();
  });

  it("parks, stands through an older commit, a failed delivery and another target's, and is met by the one that carries it", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    await w.deliver("prd", c1);
    const by = await db.createTodo(w.product.id, "Deliver prd", { creator: "agent" });
    await w.waitFor({ target: "prd", repo: "infra", commit: c2.slice(0, 9), by: by.ref });
    expect(w.hooks.finish).toHaveBeenCalled();
    const parked = (await db.getTodo(w.todo.id))!;
    expect(parked.waitOn).toEqual({ kind: "delivery", target: "prd", repo: "infra", commit: c2, by: by.ref });
    expect(waitLabel(parked.waitOn!)).toBe(`prd carrying infra ${c2.slice(0, 7)}, which ${by.ref} delivers`);

    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    await w.deliver("prd", c2, "failed");
    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    await w.deliver("hub", c2);
    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    await w.deliver("prd", c1);
    expect((await parkSweep(sweepWorld)).met).toEqual([]);

    const c3 = await w.land("infra", "main.tf", "# three");
    await w.deliver("prd", c3);
    expect((await parkSweep(sweepWorld)).met).toEqual([w.todo.id]);
    const met = (await db.getTodo(w.todo.id))!;
    expect(met.waitMetAt).not.toBeNull();
    expect(restRevivalMessage(met)).toContain(`the newest finished delivery to "prd" carries infra ${c2.slice(0, 7)} or a commit descended from it`);
  });

  it("is stamped own only where the waiting todo's own landing landed that very commit (AFK-2356)", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    const other = await db.createTodo(w.product.id, "Someone else's change", { creator: "agent" });
    const landed = async (ref: string, sha: string) => {
      const l = await db.createLanding({ productId: w.product.id, repoName: "infra", sessionId: null, ref, branch: "b", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    };
    await landed(other.ref, c1);
    await landed(w.todo.ref, c2);
    await w.waitFor({ target: "prd", repo: "infra", commit: c1 });
    expect((await db.getTodo(w.todo.id))!.waitOn).toEqual({ kind: "delivery", target: "prd", repo: "infra", commit: c1 });
    await w.waitFor({ target: "prd", repo: "infra", commit: c2.slice(0, 7) });
    expect((await db.getTodo(w.todo.id))!.waitOn).toEqual({ kind: "delivery", target: "prd", repo: "infra", commit: c2, own: true });
  });

  it("is met on the code repo's commit where the target runs it at a pin", async () => {
    const w = await world();
    const a1 = await w.land("app", "chart.txt", "v1");
    const a2 = await w.land("app", "chart.txt", "v2");
    const d1 = await w.land("deploy", "app.commit", a1);
    await w.deliver("hub", d1);
    await w.waitFor({ target: "hub", repo: "app", commit: a2 });
    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    const d2 = await w.land("deploy", "app.commit", a2);
    await w.deliver("hub", d2);
    expect((await parkSweep(sweepWorld)).met).toEqual([w.todo.id]);
  });

  it("stands on a helm target whose delivery moves the pin but not the images it runs (AFK-1912)", async () => {
    const w = await world();
    const a1 = await w.land("app", "hub.txt", "v1");
    const a2 = await w.land("app", "hub.txt", "v2");
    const d1 = await w.land("deploy", { "hub/release.json": JSON.stringify({ commit: a1, images: [] }), "app.commit": a1 });
    await w.deliver("helm", d1);
    await w.waitFor({ target: "helm", repo: "app", commit: a2 });
    // The pin moves past the commit, as a volume-only delivery's would, and the images stay.
    const pinOnly = await w.land("deploy", "app.commit", a2);
    expect(await w.tool("wait_for").run({ delivery: { target: "helm", repo: "app", commit: a2 }, why: "again" } as never)).not.toMatch(/already carries/);
    await w.deliver("helm", pinOnly);
    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    expect((await readDeliveryWait(w.product, { target: "helm", repo: "app", commit: a2 })).state).toBe("waiting");
    expect(await placeCarries(w.product, { by: "target", target: (await db.getDeliveryTarget(w.product.id, "helm"))! }, "app", a2, pinOnly)).toBe(false);
    // The images move but the pin is behind: still not run.
    const pinBehind = await w.land("deploy", { "app.commit": a1, "hub/release.json": JSON.stringify({ commit: a2, images: [] }) });
    expect(await placeCarries(w.product, { by: "target", target: (await db.getDeliveryTarget(w.product.id, "helm"))! }, "app", a2, pinBehind)).toBe(false);
    // Both carry it: met.
    const both = await w.land("deploy", "app.commit", a2);
    await w.deliver("helm", both);
    expect((await parkSweep(sweepWorld)).met).toEqual([w.todo.id]);
  });

  it("forks git for a helm version once, however many looks read it (AFK-1912, rule 2.14)", async () => {
    const w = await world();
    const a1 = await w.land("app", "hub.txt", "v1");
    const a2 = await w.land("app", "hub.txt", "v2");
    await w.land("deploy", "hub/release.json", JSON.stringify({ commit: a1.slice(0, 12), images: [] }));
    const d = await w.land("deploy", "app.commit", a2);
    const target = (await db.getDeliveryTarget(w.product.id, "helm"))!;
    const log = path.join(sandbox.home, `git-${w.product.slug}.log`);
    const standIn = path.join(sandbox.home, `git-${w.product.slug}.sh`);
    writeFileSync(standIn, `#!/bin/sh\necho "$1" >> "${log}"\nexec git "$@"\n`, { mode: 0o755 });
    writeFileSync(log, "");
    vi.stubEnv("AFK_GIT", standIn);
    try {
      const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
      // The first look reads the pin and release.json, resolves the image's short commit, and asks each ancestry.
      expect(await placeCarries(w.product, { by: "target", target }, "app", a1, d)).toBe(true);
      expect(calls()).toEqual(["show", "show", "rev-parse", "merge-base"]);
      writeFileSync(log, "");
      expect(await placeCarries(w.product, { by: "target", target }, "app", a1, d)).toBe(true);
      expect(await placeCarries(w.product, { by: "target", target }, "app", a2, d)).toBe(false);
      // Later looks fork only for an ancestry not asked before.
      expect(calls()).toEqual(["merge-base"]);
      // A read of the images' file that git fails is never kept: the next look asks again.
      const d2 = await w.land("deploy", "README", "again");
      writeFileSync(standIn, `#!/bin/sh\necho "$1" >> "${log}"\ncase "$2" in *release.json) exit 1;; esac\nexec git "$@"\n`, { mode: 0o755 });
      expect(await placeCarries(w.product, { by: "target", target }, "app", a1, d2)).toBe(true);
      writeFileSync(standIn, `#!/bin/sh\necho "$1" >> "${log}"\nexec git "$@"\n`, { mode: 0o755 });
      writeFileSync(log, "");
      expect(await placeCarries(w.product, { by: "target", target }, "app", a1, d2)).toBe(true);
      // The pin, kept for good at its full commit (AFK-10005), isn't read again; release.json and its image's commit are.
      expect(calls()).toEqual(["show", "rev-parse"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is met on the image repo's commit once every image the pointer's values name carries it", async () => {
    const w = await world();
    const a1 = await w.land("app", "web.txt", "v1");
    const a2 = await w.land("app", "web.txt", "v2");
    const d1 = await w.land("deploy", "values/stg.yaml", `web:\n  tag: ${a1}\nworker:\n  tag: ${a1}\n`);
    await w.deliver("stg", d1);
    await w.waitFor({ target: "stg", repo: "app", commit: a2 });
    const half = await w.land("deploy", "values/stg.yaml", `web:\n  tag: ${a2}\nworker:\n  tag: ${a1}\n`);
    await w.deliver("stg", half);
    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    const both = await w.land("deploy", "values/stg.yaml", `web:\n  tag: ${a2}\nworker:\n  tag: ""\n`);
    await w.deliver("stg", both);
    expect((await parkSweep(sweepWorld)).met).toEqual([w.todo.id]);
  });
});

describe("what Releases and a todo's journey read of the same places (AFK-2012)", () => {
  it("shows an app todo's journey the targets that run app at a pin or as images, not only app's own rows", async () => {
    const w = await world();
    const a1 = await w.land("app", "web.txt", "v1");
    const landing = await db.createLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: w.todo.ref, branch: "b", headSha: a1 });
    await db.updateLanding(landing.id, { state: "landed", landedSha: a1 });
    const d1 = await w.land("deploy", "app.commit", a1);
    await w.deliver("hub", d1);
    const d2 = await w.land("deploy", "values/stg.yaml", `web:\n  tag: ${a1}\nworker:\n  tag: ${a1}\n`);
    await w.deliver("stg", d2);
    // Each version the carries' warm walks takes longer than a look waits, as a loaded suite's forks can (AFK-14675).
    const standIn = path.join(sandbox.home, `git-${w.product.slug}.sh`);
    writeFileSync(standIn, `#!/bin/sh\ncase "$1" in rev-list) sleep ${(KEPT_WAIT_MS * 2) / 1000};; esac\nexec git "$@"\n`, { mode: 0o755 });
    vi.stubEnv("AFK_GIT", standIn);
    let things: Awaited<ReturnType<typeof readJourneyReleased>>;
    try {
      // Releases read now, rather than as kept for the product, which a first look may not have in yet;
      // and the warm waited out, not a look's budget, inside the case's own timeout.
      const world: JourneyWorld = { ...platformJourneyWorld, releases: (id) => readReleases(id), ready: (p, asks) => carriesReady(p, asks, 10_000) };
      things = (await readJourneyReleased((await db.getTodo(w.todo.id))!, world))!;
    } finally {
      vi.unstubAllEnvs();
    }
    // Each row names its own place: hub and stg, never "Target".
    expect(things.find((t) => t.name === "hub")).toMatchObject({ repo: "app", places: [{ label: "Workshop" }, { label: "hub", reached: true }] });
    expect(things.find((t) => t.name === "stg")).toMatchObject({ repo: "app", places: [{ label: "Workshop" }, { label: "stg", reached: true }] });
    // prd runs infra alone, so it isn't app's.
    expect(things.some((t) => t.name === "prd")).toBe(false);
  });

  it("names a one-step row's own target, as its move sheet's heading and gates say it", async () => {
    const w = await world();
    const a1 = await w.land("app", "web.txt", "v1");
    await w.deliver("hub", await w.land("deploy", "app.commit", a1));
    const a2 = await w.land("app", "web.txt", "v2");
    const d2 = await w.land("deploy", "app.commit", a2);
    // Evaluated, not yet delivered: the move onto hub.
    await db.recordEvaluation({ productId: w.product.id, target: "hub", version: d2, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
    await w.waitFor({ target: "hub", repo: "app", commit: a2 });
    const payload = (await readReleases(w.product.id))!;
    const group = payload.groups.find((g) => g.rows.some((r) => r.key === "target:hub"))!;
    const row = group.rows.find((r) => r.key === "target:hub")!;
    // Its heading's place is shared, so it says "Target"; the row names hub, and takes app through the pin.
    expect(group.places[1].label).toBe("Target");
    expect(row.places.map((p) => p.name)).toEqual(["Workshop", "hub"]);
    expect(row).toMatchObject({ repo: "deploy", takes: ["deploy", "app"] });
    const sheet = (await readMove(w.product.id, "target:hub", 0))!;
    expect(sheet).toMatchObject({ name: "hub", to: "hub", version: d2 });
    expect(sheet.waiting.map((x) => x.ref)).toEqual([w.todo.ref]);
  });
});

describe("a Do's wait on a delivery another todo's session makes (AFK-2787)", () => {
  /** The wait AFK-1933 parked on: a helm target's own repo, `by` the todo whose Do delivers a commit descended from it. */
  async function parkedOnCarrier() {
    const w = await world();
    const c1 = await w.land("deploy", "deploy/hub/install.sh", "# one");
    const carrier = await db.createTodo(w.product.id, "Fence the cell", { creator: "agent" });
    await db.setTodoOnActivity(BY_PLATFORM, carrier.id, true);
    const carrierDo = await db.createSession("todo", carrier.id, "Do", "do");
    await w.waitFor({ target: "helm", repo: "deploy", commit: c1, by: carrier.ref });
    const c2 = await w.land("deploy", "deploy/hub/install.sh", "# two");
    const deliverByCarrier = async () => {
      const d = await db.recordEvaluation({ productId: w.product.id, target: "helm", version: c2, changes: [], changeText: "", pins: {}, sessionId: carrierDo.id, job: "do" });
      clock += 60_000;
      await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date(clock).toISOString() });
    };
    return { ...w, c1, carrier, deliverByCarrier };
  }

  it("is met by the park sweep, and the ready sweep's due set takes the Do, once the carrier's descendant is delivered", async () => {
    const w = await parkedOnCarrier();
    expect((await parkSweep(sweepWorld)).met).toEqual([]);
    await w.deliverByCarrier();
    // The park sweep runs within its minute, and a finished delivery nudges it at once.
    expect((await parkSweep(sweepWorld)).met).toEqual([w.todo.id]);
    const { due, held } = await restsOver();
    expect(due.has(w.todo.id)).toBe(true);
    expect(held.has(w.todo.id)).toBe(false);
  });

  it("is still met under a need someone else wrote while it waited, which holds the revive and names itself on the card", async () => {
    const w = await parkedOnCarrier();
    await new Promise((r) => setTimeout(r, 5));
    await db.addTodoNeed(BY_PLATFORM, w.todo.ref, w.carrier.ref);
    await w.deliverByCarrier();
    expect((await parkSweep(sweepWorld)).met).toEqual([w.todo.id]);
    // Held (AFK-1921's A1), and said so rather than "waiting on" a delivery that has happened.
    const { due, held } = await restsOver();
    expect(due.has(w.todo.id)).toBe(false);
    expect(held.get(w.todo.id)).toEqual([w.carrier.ref]);
    const todo = (await db.listTodosOnActivity()).find((t) => t.id === w.todo.id)!;
    const chains = await waitChainsFor([todo], new Set(held.keys()));
    expect(columnFor(todo, null, chains.get(todo.id) ?? null, false, false, true)).toBe("blocked");
    expect(heldCardLine(held.get(todo.id)!, queuedLead(todo, false))).toBe(
      `helm carries deploy ${w.c1.slice(0, 7)} · resumes once ${w.carrier.ref} closes`,
    );
    await db.setTodoState(BY_PLATFORM, w.carrier.id, "closed", "done");
    expect((await restsOver()).due.has(w.todo.id)).toBe(true);
  });
});

describe("a Do's wait on a delivery nothing can meet (AFK-1924)", () => {
  const sweep = { ...sweepWorld, impossible: async (todos: Parameters<typeof impossibleWaits>[0]) => await impossibleWaits(todos) };

  it("revives the Do, saying why, once its commit is no longer on main", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    await w.deliver("prd", c1);
    await w.waitFor({ target: "prd", repo: "infra", commit: c2 });
    expect((await parkSweep(sweep)).met).toEqual([]);

    // Main is re-rooted past it: a delivery of main will never carry it.
    const repo = w.product.repos.find((r) => r.name === "infra")!.localPath;
    git(repo, "reset", "-q", "--hard", c1);
    await w.land("infra", "other.tf", "# elsewhere");
    expect((await parkSweep(sweep)).met).toEqual([w.todo.id]);
    const met = (await db.getTodo(w.todo.id))!;
    expect(met.waitOn).toMatchObject({ kind: "delivery", impossible: `infra ${c2.slice(0, 7)} is no longer on infra's main, so no delivery will carry it` });
    expect(restRevivalMessage(met)).toContain("not as you hoped: it can no longer happen, because infra");
    expect(waitLabel(met.waitOn!)).toBe(`prd carrying infra ${c2.slice(0, 7)}`);
  });

  it("reads main as the branch afk's remote names it, on a repo whose main is master (AFK-2617)", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    // The checkout's line is master, so the mirror's is too, and its HEAD names it: no refs/heads/main is left.
    const repo = w.product.repos.find((r) => r.name === "infra")!.localPath;
    git(repo, "branch", "-q", "-m", "main", "master");
    const bare = bareRepoPath(w.product.slug, "infra");
    git(bare, "branch", "-q", "-m", "main", "master");
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/master");
    await w.deliver("prd", c1);
    await expect(w.waitFor({ target: "prd", repo: "infra", commit: "0000000" })).rejects.toThrow(/0000000 isn't a commit on infra's main/);
    await w.waitFor({ target: "prd", repo: "infra", commit: c2 });
    expect(w.hooks.finish).toHaveBeenCalled();
    // Still on master, so the park sweep leaves it standing rather than call it gone.
    expect((await parkSweep(sweep)).met).toEqual([]);
    expect((await db.getTodo(w.todo.id))!.waitOn).toEqual({ kind: "delivery", target: "prd", repo: "infra", commit: c2 });
  });

  it("revives the Do once its target is gone, and leaves a wait still on main alone", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    await w.deliver("prd", c1);
    await w.waitFor({ target: "prd", repo: "infra", commit: c2 });
    await w.land("infra", "main.tf", "# three");
    expect((await parkSweep(sweep)).met).toEqual([]);
    await db.removeDeliveryTarget(w.product.id, "prd");
    expect((await parkSweep(sweep)).met).toEqual([w.todo.id]);
    expect((await db.getTodo(w.todo.id))!.waitOn).toMatchObject({ impossible: expect.stringMatching(/has no delivery target prd/) });
  });
});

describe("a todo's own wait on a delivery", () => {
  // AFK-2611: a Backlog delivery await is an edge of the loop graph, so a write closing a loop through it is refused, as wait_for's is (AFK-2305).
  it("is refused where the fixes holding its target already wait on the todo", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    await w.deliver("prd", c1);
    const c2 = await w.land("infra", "main.tf", "# two");
    const later = await db.createTodo(w.product.id, "Check prd after the release", { creator: "agent" });
    const fix = await db.createTodo(w.product.id, "Fix the finding", { creator: "agent" });
    await db.addTodoNeed(BY_PLATFORM, fix.id, later.ref);
    const review = await db.createRangeReview({ productId: w.product.id, chain: "infra", target: "prd", ranges: [], askedBy: null });
    await db.endRangeReview(review.id, "failed", [], null);
    await db.setRangeReviewFixes(review.id, [fix.ref]);
    const update = (target: string) => Promise.resolve().then(() => w.tool("update_todo").run({ todo_id: later.ref, wait: { delivery: { target, repo: "infra", commit: c2 } } } as never));
    await expect(update("prd")).rejects.toThrow(
      `${later.ref} waits on prd, which ${fix.ref} holds as a failed release Verify's fix would close a loop, since ${fix.ref} needs ${later.ref}`,
    );
    expect((await db.getTodo(later.id))!.awaits).toBeNull();
    // Once a later review passes, nothing holds prd, and the same await is written.
    const passed = await db.createRangeReview({ productId: w.product.id, chain: "infra", target: "prd", ranges: [], askedBy: null });
    await db.endRangeReview(passed.id, "passed", [], null);
    await update("prd");
    expect((await db.getTodo(later.id))!.awaits).toMatchObject({ kind: "delivery", target: "prd" });
  });

  it("is checked as it is written, and lifts itself once a delivery carries it", async () => {
    const w = await world();
    const c1 = await w.land("infra", "main.tf", "# one");
    const c2 = await w.land("infra", "main.tf", "# two");
    await w.deliver("prd", c1);
    const later = await db.createTodo(w.product.id, "Check prd after the release", { creator: "agent" });
    const update = (wait: Record<string, unknown>) => Promise.resolve().then(() => w.tool("update_todo").run({ todo_id: later.ref, wait } as never));
    await expect(update({ delivery: { target: "prd", repo: "infra", commit: c1 } })).rejects.toThrow(/carry on now/);
    await update({ delivery: { target: "prd", repo: "infra", commit: c2.slice(0, 7) } });
    const waiting = (await db.getTodo(later.id))!;
    expect(waiting.awaits).toEqual({ kind: "delivery", target: "prd", repo: "infra", commit: c2 });
    expect(sayAwait(waiting.awaits!)).toBe(`prd carrying infra ${c2.slice(0, 7)}`);

    const lifted = vi.fn();
    const awaitWorld = {
      runningCommit: async () => null,
      carries: async () => false,
      vmBootedAt: async () => null,
      check: async () => ({ passed: false }),
      occurred: async () => null,
      delivered: async (todo: { productId: string }, wait: Extract<TodoAwait, { kind: "delivery" }>) => {
        const read = await readDeliveryWait((await db.getProduct(todo.productId))!, wait);
        return read.state === "met" ? read.delivery : null;
      },
      lifted,
    };
    expect(await sweepAwaits(awaitWorld)).not.toContain(later.ref);
    await w.deliver("prd", c2);
    expect(await sweepAwaits(awaitWorld)).toContain(later.ref);
    const done = (await db.getTodo(later.id))!;
    expect(done.awaits).toBeNull();
    expect(done.awaitLifted).toMatch(new RegExp(`^prd carrying infra ${c2.slice(0, 7)}: prd runs ${c2.slice(0, 7)}, which carries it\\. Lifted by afk`));
  });
});
