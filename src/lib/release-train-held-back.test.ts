/**
 * afk's own prepare of a hub's newest signed build meeting a hold in the
 * hub's cluster (AFK-9992), on real git and the store: a Delivery item on a
 * mate keeps the build untried, a hold met after the prepare's start hands
 * the try back uncounted, and the build is prepared again, or staged, once
 * the hold ends. afk-deploy's lander and the hub's evaluation are scripted:
 * the landing moves main to the release's branch, and the evaluation is
 * recorded as `deliver.ts` records one, since the gate's own rows hold what
 * it judges (`gate.test.ts`).
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "./domain/releases";

vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-held-back-"));
});

vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
vi.mock("./cells/release", async (original) => ({ ...(await original<typeof import("./cells/release")>()), keepInCell: async () => "✓ kept", keepPinned: async () => null }));
vi.mock("./shell-env", () => ({ shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }) }));
// The cell that built every release here names itself.
vi.mock("./store/bound/cells", async (original) => ({ ...(await original<typeof import("./store/bound/cells")>()), getCell: async () => ({ environments: { cell: "acme" } }) }));

/** What happens while afk-deploy's landing runs, as a delivery another asker starts in the hub's cluster meanwhile. */
const during: { landing: (() => Promise<void>) | null; landings: number } = { landing: null, landings: 0 };

vi.mock("./lander", async (original) => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const path = await import("node:path");
  const { bareRepoPath } = await import("./git-remote");
  const { getProduct } = await import("./store/bound/products");
  const { execFileSync } = await import("node:child_process");
  let staged: { bare: string; checkout: string; branch: string } | null = null;
  return {
    ...(await original<typeof import("./lander")>()),
    requestLanding: async (base: { productId: string; repoName: string; branch: string; confirm?: unknown }) => {
      const product = (await getProduct(base.productId))!;
      staged = { bare: bareRepoPath(product.slug, base.repoName), checkout: product.repos.find((r) => r.name === base.repoName)!.localPath, branch: base.branch };
      return base.confirm ? { landing: { id: "landing" } } : { preview: { paths: [], diff: "" } };
    },
    // Landed as the lander lands it: the checkout's main and its mirror's moved to the staged branch.
    holdLanding: async () => {
      during.landings++;
      const sha = readFileSync(path.join(staged!.bare, "refs", "heads", "s", "release", staged!.branch), "utf8").trim();
      execFileSync("git", ["fetch", "--quiet", staged!.bare, sha], { cwd: staged!.checkout });
      execFileSync("git", ["update-ref", "refs/heads/main", sha], { cwd: staged!.checkout });
      writeFileSync(path.join(staged!.bare, "refs", "heads", "main"), `${sha}\n`);
      await during.landing?.();
      return { state: "landed", landedSha: sha };
    },
  };
});

vi.mock("./delivery/deliver", async (original) => {
  const { recordEvaluation } = await import("./store/bound/deliveries");
  return {
    ...(await original<typeof import("./delivery/deliver")>()),
    evaluateDelivery: async (product: { id: string }, target: string, version: string, who: { sessionId: string | null; job: string | null }) =>
      recordEvaluation({ productId: product.id, target, version, changes: [{ adapter: "helm", what: "release", where: target, from: "a", to: "b" } as never], changeText: "~ release", pins: {}, sessionId: who.sessionId, job: who.job }),
  };
});

const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/ops")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/chains")) };
const { startRepos, world, git } = await import("./proposed-deliveries-testing");
const { bareRepoPath } = await import("./git-remote");
const { afkPrepareDue, afkPrepareFailed } = await import("./proposed-deliveries-prepare");
const { afkPrepareSubject } = await import("./afk-jobs");
const { releasePrep } = await import("./release-target");
const { platformPromoteWorld } = await import("./delivery/promote");
const { promotions } = await import("./delivery/candidates");
const { log } = await import("./log");

beforeAll(startRepos);

afterEach(() => {
  delete process.env.AFK_RELEASE_TARGET;
  during.landing = null;
  during.landings = 0;
  vi.restoreAllMocks();
});

const SIGNED = Object.fromEntries(["hub", "shell", "runner", "builder", "default"].map((n) => [n, { repository: `release/${n}`, digest: "sha256:1", tag: "t", signature: "sha256:s" }]));
const BOTH = new Map<string, unknown>([["hub", {}], ["stg-hub", {}]]);

/** A hub whose chain stages on `stg-hub`, with `hub-bundle` beside `hub` in its cluster, and afk-deploy's hub values a release is written into. */
async function hub() {
  const w = await world();
  process.env.AFK_RELEASE_TARGET = `${w.product.slug}/hub`;
  const helm = (script: string, context: string, rung: "staging" | "production"): HelmTargetSpec =>
    ({ kind: "helm", repo: "deploy", script, context, credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, place: { installation: rung === "staging" ? "Acme's staging" : "Acme's hub", rung, group: "acme" } }) as HelmTargetSpec;
  await db.putDeliveryTarget(w.product.id, "stg-hub", helm("deploy/hub/install.sh stg-hub", "staging", "staging"));
  await db.putDeliveryTarget(w.product.id, "hub", helm("deploy/hub/install.sh hub", "colima", "production"));
  await db.putDeliveryTarget(w.product.id, "hub-bundle", helm("deploy/cluster-base/install.sh hub", "colima", "production"));
  await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }] }, "deploy", w.deploy0);
  const values = "image:\n  digest: x\ncells:\n  sessions:\n    runner: a\n    builder: b\n    toolchain:\n      image: c\n";
  await w.land("deploy", { "hub/hub.env": "AFK_HUB_VALUES=values.yaml\n", "hub/values.yaml": values, "stg-hub/hub.env": "AFK_HUB_VALUES=values.yaml\n", "stg-hub/values.yaml": values });
  const b = await db.startReleaseBuild({ productId: w.product.id, sha: w.afk0, cellId: "cell" });
  await db.finishReleaseBuild(b.id, { state: "built", images: SIGNED as never });
  const woken = (subject: string, since?: string) => db.opsWokenFor(w.product.id, "prepare", subject, since);
  const due = async () => await afkPrepareDue(w.product, await db.listReleaseBuilds(w.product.id, { limit: 20 }), BOTH, { woken, refused: async () => false });
  const failed = async () => await afkPrepareFailed((await db.getReleaseBuild(b.id))!, woken);
  /** afk's prepare as its promotion starts it, run to its end. */
  const prepare = async () => {
    const d = await due();
    expect(d).toMatchObject({ build: { id: b.id } });
    await (await platformPromoteWorld()).prepare(w.product, d!);
    await vi.waitFor(() => expect(releasePrep().step).toBeNull(), { timeout: 30_000 });
  };
  /** A delivery another asker started on `target`, running. */
  const running = async (target: string) => {
    const d = await w.evaluated(target, w.deploy0);
    await db.updateDelivery(d.id, { state: "running", confirmedAt: new Date().toISOString() });
    return d;
  };
  const end = (id: string) => db.updateDelivery(id, { state: "delivered", finishedAt: new Date().toISOString() });
  const main = () => git(bareRepoPath(w.product.slug, "deploy"), "rev-parse", "main");
  return { ...w, b, due, failed, prepare, running, end, main };
}

describe("afk's prepare meeting a hold in the hub's cluster (AFK-9992)", () => {
  it("tries no build while a Delivery item stands on a mate of the hub, and one refused at its start by a race stays counted", async () => {
    const w = await hub();
    const bundle = await w.evaluated("hub-bundle", w.deploy0);
    await db.deferQuestion({
      productId: w.product.id,
      todoId: null,
      sessionId: bundle.sessionId!,
      question: `Deliver ${bundle.version.slice(0, 7)} to hub-bundle`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: w.product.slug, target: "hub-bundle", version: bundle.version, changeSet: bundle.changeText, what: "a change" } },
    });
    // prepareRelease's own start check refuses it, so afkPrepareDue offers nothing, and nothing is stamped.
    expect(await w.due()).toBeNull();
    expect(await db.opsWokenFor(w.product.id, "prepare", afkPrepareSubject(w.b.id))).toBe(false);
    expect(await w.failed()).toBe(false);
    // Declined, it holds nothing, and the build is due.
    await db.updateDelivery(bundle.id, { state: "declined", finishedAt: new Date().toISOString() });
    const d = await w.due();
    expect(d).toMatchObject({ build: { id: w.b.id } });
    // A delivery started between afkPrepareDue's read and the call refuses the prepare at its start: that try stays counted.
    const race = await w.running("hub-bundle");
    await expect((await platformPromoteWorld()).prepare(w.product, d!)).rejects.toThrow(new RegExp(`a delivery to hub-bundle at [0-9a-f]{7} is running in colima, the cluster hub acts in, asked by an ops_manager session \\(delivery ${race.id}\\): prepare once it ends`));
    expect(await w.failed()).toBe(true);
  });

  it("hands back a try a delivery started during its landing would refuse, and evaluates hub at the commit that try landed once it ends", { timeout: 60_000 }, async () => {
    const w = await hub();
    const warn = vi.spyOn(log, "warn");
    let race: { id: string } | null = null;
    during.landing = async () => {
      race = await w.running("hub-bundle");
    };
    await w.prepare();
    const landed = w.main();
    expect(during.landings).toBe(1);
    // Nothing was evaluated, the try's stamp is gone, and no read finds it failed.
    expect((await db.getReleaseBuild(w.b.id))!.deliveryId).toBeNull();
    expect(await db.opsWokenFor(w.product.id, "prepare", afkPrepareSubject(w.b.id))).toBe(false);
    expect(await w.failed()).toBe(false);
    const said = warn.mock.calls.filter(([scope]) => scope === "release").map(([, line]) => line);
    expect(said).toEqual([expect.stringMatching(new RegExp(`^preparing afk ${w.afk0.slice(0, 7)} met a hold before evaluating hub at ${landed.slice(0, 7)}, so the try isn't counted, and afk prepares it again once the hold ends: a delivery to hub-bundle at [0-9a-f]{7} is running in colima`))]);
    // While the delivery runs, afk tries nothing.
    expect(await w.due()).toBeNull();
    expect(await w.failed()).toBe(false);
    // Once it ends, afk prepares the build again: afk-deploy already names it, so nothing lands, and hub is evaluated at the commit the first try landed, as afk's own.
    await w.end(race!.id);
    during.landing = null;
    await w.prepare();
    expect(during.landings).toBe(1);
    expect(w.main()).toBe(landed);
    const build = (await db.getReleaseBuild(w.b.id))!;
    expect(build.deployCommit).toBe(landed);
    expect(await db.getDelivery(build.deliveryId!)).toMatchObject({ target: "hub", version: landed, state: "evaluated", job: "afk_promotion" });
    expect(await w.failed()).toBe(false);
  });

  it("leaves the build to staging and hub's promotion where staging takes the commit a handed-back try landed first", { timeout: 60_000 }, async () => {
    const w = await hub();
    let race: { id: string } | null = null;
    during.landing = async () => {
      race = await w.running("hub-bundle");
    };
    await w.prepare();
    const landed = w.main();
    await w.end(race!.id);
    // The landing's staging proposal goes first: staging runs the commit, so afkPrepareDue offers the build no second prepare.
    const staged = await w.evaluated("stg-hub", landed, { job: "afk_promotion" });
    await db.updateDelivery(staged.id, { state: "delivered", confirmedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    expect(await w.due()).toBeNull();
    expect(await w.failed()).toBe(false);
    // hub takes it as the step after staging, at the commit staging runs, so neither path strands the build.
    const { due } = await promotions(w.product, async () => ({ evidence: [] }));
    expect(due).toMatchObject([{ target: "hub", from: "stg-hub", version: landed, evaluated: null }]);
  });
});
