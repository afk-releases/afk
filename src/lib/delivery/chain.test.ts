import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryChainSpec } from "../domain/delivery-chains";
import type { DocMeta } from "../domain/documents";
import type { AppStoreTargetSpec, HelmTargetSpec, TerraformTargetSpec } from "../domain/releases";
import { utcWords } from "../moment-words";
import { commitFiles, initRepo } from "../git-objects-testing";

/**
 * Delivery chains (AFK-1002) end to end, on two Terraform Cloud targets that
 * live in memory (`tfc-stub.ts`) and real git: a skipped step refused, a
 * soak overridden and recorded, a rollback, and the code a target runs at a
 * pin read as the version's own. `range-review.test.ts` has the `verified`
 * and `range` gates.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-chain-"));
  process.env.AFK_HOME = home;
  return { home };
});

// The release gate's runs (AFK-11878), stood in for: each start an evaluation asks for, by repo, check and commit.
const started = vi.hoisted(() => [] as string[]);
vi.mock("./release-check-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./release-check-run")>()),
  startReleaseRun: (_product: unknown, g: { repo: string; check: string }, sha: string) => (started.push(`${g.repo}/${g.check}@${sha}`), true),
}));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/tools")), ...(await import("../store/bound/landings")), ...(await import("../store/bound/release-runs")), ...(await import("../store/bound/chains")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/journeys")), ...(await import("../store/bound/journey-replays")), ...(await import("../store/bound/journey-runs")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { mirror } = await import("./delivery-testing");
const { confirmDelivery, contextFor, evaluateDelivery, refreshCheckLines } = await import("./deliver");
const { chainProblem, chainSpecSchema, describeChain, judgeChain } = await import("./chain");
const { setRangeReviewStarter } = await import("../range-review");
const { resetTfcStub } = await import("./tfc-stub");
const { setAscStubForTests } = await import("./asc-stub");
const { buildPlaces } = await import("./journeys-gates");
const { stagingHold } = await import("./candidates");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

function policy(block: string) {
  return {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${block}\n\`\`\`\n` }),
  };
}

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const QUEUE = `resource "aws_sqs_queue" "jobs" {\n  name = "jobs"\n}\n`;
const POLICY = policy(["soak: 24h", "deliver: stg by do, ops_manager", "deliver: prd by do, ops_manager"].join("\n"));
const DO = { sessionId: "sess-do", job: "do" };

/** A product with one repo, two Terraform targets on the stub and a chain stg → prd whose prd step names a soak. */
async function world(gates: DeliveryChainSpec["steps"][number]["gates"] = [{ gate: "soak" }]) {
  const p = await db.createProduct(`chain ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  // Its commits written in process, and afk's remote reading the checkout's objects (AFK-12664).
  initRepo(repo.localPath);
  const baseline = commitFiles(repo.localPath, { "aws/main.tf": TF("before-the-chain") }, "Before the chain");
  await db.setProductRole(p.id, "tech_lead", true);
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await mirror(bare, repo.localPath);
  // The app another chain carries: its build on sale is what a floor gate reads (AFK-1142).
  const till: AppStoreTargetSpec = { kind: "app-store", api: "stub://asc", bundleId: "com.example.till", repo: "infra", project: "Till.xcodeproj", workspace: null, scheme: "Till", configuration: "Release", steps: [], xcode: null, identity: token, apiKey: token, files: null, upload: false };
  await db.putDeliveryTarget(product.id, "till", till);
  for (const name of ["stg", "prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  const spec: DeliveryChainSpec = { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates }] };
  expect(chainProblem("infra", spec, await db.listDeliveryTargets(product.id), [])).toBeNull();
  await db.putDeliveryChain(product.id, "infra", spec, "infra", baseline);
  const land = (text: string, message = "Change the bucket", file = "aws/main.tf") => {
    const sha = commitFiles(repo.localPath, { [file]: text }, message);
    writeFileSync(path.join(bare, "refs", "heads", "main"), `${sha}\n`);
    return sha;
  };
  return { product, bare, baseline, land };
}

async function deliver(product: Awaited<ReturnType<typeof world>>["product"], target: string, version: string) {
  const d = await evaluateDelivery(product, target, version, DO, POLICY);
  return confirmDelivery(product, d.id, { changeSet: d.changeText, what: `to ${target}` }, DO, undefined, { world: POLICY });
}

beforeEach(() => {
  resetTfcStub();
  setAscStubForTests({});
  setRangeReviewStarter(async () => {});
});

/**
 * The bound of a test that runs dozens of git commands: the floor case and
 * the three on `pinned()`. A stall of the lander's process spawns stretches
 * each (AFK-4496): with every git command held 0.3 s, each of these four went
 * past the suite's 15 s in some whole-file runs, and the slowest took 25.8 s.
 */
const GIT_HEAVY_BOUND = 45_000;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An app, and a deploy repo whose afk.commit pins it, with a hub chain gated on verified and range; the hub runs d0. */
async function pinned() {
  const p = await db.createProduct(`pinned ${Math.random().toString(36).slice(2)}`);
  const code = await db.createProductRepo(p.id, "app");
  const deploy = await db.createProductRepo(p.id, "deploy");
  for (const r of [code, deploy]) {
    mkdirSync(r.localPath, { recursive: true });
    git(r.localPath, "init", "-q", "-b", "main");
  }
  const product = (await db.getProduct(p.id))!;
  const bares = { app: bareRepoPath(product.slug, "app"), deploy: bareRepoPath(product.slug, "deploy") };
  const land = (repo: "app" | "deploy", file: string, text: string, message: string) => {
    const cwd = repo === "app" ? code.localPath : deploy.localPath;
    const sha = commit(cwd, file, text, message);
    git(bares[repo], "fetch", "-q", cwd, "+main:main");
    return sha;
  };
  /**
   * Commits on a repo's main, each writing one file, landed: their shas. One
   * fast-import, a reset and a fetch, where `land` takes four git commands a
   * commit, since a stall of the lander's spawns stretches every one (AFK-4496).
   */
  const landAll = (repo: "app" | "deploy", commits: [file: string, text: string, message: string][]) => {
    const cwd = repo === "app" ? code.localPath : deploy.localPath;
    const at = Math.floor(Date.now() / 1000);
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
    const stream = commits
      .map(([file, text, message], i) => `commit refs/heads/main\nmark :${i + 1}\ncommitter s <s@afk.invalid> ${at} +0000\n${data(message)}${i === 0 ? "from refs/heads/main^0\n" : ""}M 100644 inline ${file}\n${data(text)}\n`)
      .join("");
    const marks = path.join(cwd, ".git", "landed-marks");
    execFileSync("git", ["fast-import", "--quiet", `--export-marks=${marks}`], { cwd, input: stream });
    git(cwd, "reset", "-q", "--hard", "main");
    git(bares[repo], "fetch", "-q", cwd, "+main:main");
    const sha = new Map(readFileSync(marks, "utf8").trim().split("\n").map((l) => l.split(" ") as [string, string]));
    return commits.map((_, i) => sha.get(`:${i + 1}`)!);
  };
  /** `n` empty commits on a repo's main, written in one fast-import, landed; the last's sha. */
  const empties = (repo: "app" | "deploy", n: number) => {
    const cwd = repo === "app" ? code.localPath : deploy.localPath;
    const at = Math.floor(Date.now() / 1000);
    const stream = Array.from({ length: n }, (_, i) => `commit refs/heads/main\ncommitter s <s@afk.invalid> ${at} +0000\ndata ${`Empty ${i}`.length}\nEmpty ${i}\n${i === 0 ? "from refs/heads/main^0\n" : ""}\n`).join("");
    execFileSync("git", ["fast-import", "--quiet"], { cwd, input: stream });
    git(bares[repo], "fetch", "-q", cwd, "+main:main");
    return git(cwd, "rev-parse", "main");
  };
  const a0 = commit(code.localPath, "install.sh", "#!/bin/sh\n", "The install script");
  await prepareBare(bares.app, code.localPath);
  const d0 = commit(deploy.localPath, "afk.commit", `${a0}\n`, "Pin the app");
  await prepareBare(bares.deploy, deploy.localPath);
  const hub: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "install.sh hub", context: "nowhere", credential: null, health: null, source: { repo: "app", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "hub", hub);
  await db.putDeliveryChain(product.id, "hub", { artefact: "hub", steps: [{ target: "hub", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "deploy", d0);
  // The hub runs d0, as it did before the chain: its range starts there, not at the chain's acceptance.
  const ran = await db.recordEvaluation({ productId: product.id, target: "hub", version: d0, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
  await db.updateDelivery(ran.id, { state: "delivered", finishedAt: new Date().toISOString() });
  const target = (await db.getDeliveryTarget(product.id, "hub"))!;
  const judge = async (version: string) => (await judgeChain({ product, target, version, prior: await db.lastDelivered(product.id, "hub"), schedule: null, git: bares.deploy }))!;
  return { product, land, landAll, empties, judge, d0, bares };
}

describe("a delivery chain", () => {
  it("refuses a skipped step, and no override lifts it", async () => {
    const w = await world();
    const v = w.land(TF("one"));
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "step")).toMatchObject({ met: false, overridable: false });
    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "skipping stg" }, DO, undefined, { world: POLICY });
    expect(out.state).toBe("refused");
    expect(out.delivery.judgement).toContain("hasn't passed stg");
  });

  it("never reads a delivery that only wrote a workspace's variables as having run the version (AFK-9174)", async () => {
    const w = await world();
    const a = w.land(TF("a"));
    expect((await deliver(w.product, "stg", a)).state).toBe("delivered");
    // Both steps' variables come from a secret now, and a version reads one of them.
    const secret = path.join(sandbox.home, `tfc-config-${w.product.slug}`);
    writeFileSync(secret, JSON.stringify({ bucket: "from-the-secret" }));
    for (const name of ["stg", "prd"]) {
      const t = (await db.getDeliveryTarget(w.product.id, name))!;
      await db.putDeliveryTarget(w.product.id, name, { ...(t.spec as TerraformTargetSpec), config: { source: secret } });
    }
    const b = w.land(`resource "aws_s3_bucket" "logs" {\n  bucket = var.bucket\n}\n${QUEUE}`, "The bucket's name from a variable, and a queue");

    const ahead = await deliver(w.product, "stg", b);
    expect(ahead.state).toBe("drifted");
    if (ahead.state !== "drifted") throw new Error("unreachable");
    expect(ahead.delivery).toMatchObject({ state: "superseded", version: b, pins: { variables: "1" } });
    expect(ahead.delivery.output).toMatch(/wrote 1 variable\(s\) on stg-\S+, and planned nothing/);
    // stg still runs a: prd's step hasn't passed.
    expect((await db.lastDelivered(w.product.id, "stg"))?.version).toBe(a);
    const early = await evaluateDelivery(w.product, "prd", b, DO, POLICY);
    expect(early.evidence.find((e) => e.key === "step")).toMatchObject({ met: false, overridable: false });

    // The fresh evaluation plans on the variable, and is judged by its step's gates, not read as a redelivery.
    expect(ahead.fresh.changes.map((i) => [i.what, i.to])).toEqual([["aws_s3_bucket.logs", "update"], ["aws_sqs_queue.jobs", "create"]]);
    const applied = await confirmDelivery(w.product, ahead.fresh.id, { changeSet: ahead.fresh.changeText, what: "to stg" }, DO, undefined, { world: POLICY });
    expect(applied.state).toBe("delivered");
    expect(applied.delivery.evidence.map((e) => e.key)).not.toContain("rollback");
    expect(applied.delivery.judgement).not.toMatch(/redelivers/);
    // Now stg has run b, prd's step passes.
    const after = await evaluateDelivery(w.product, "prd", b, DO, POLICY);
    expect(after.evidence.find((e) => e.key === "step")).toMatchObject({ met: true });
  }, GIT_HEAVY_BOUND);

  it("holds a version on its soak, and an override advances it, on the record", async () => {
    const w = await world();
    const v = w.land(TF("two"), "A second bucket name");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");

    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    const by = (k: string) => d.evidence.find((e) => e.key === k)!;
    expect(by("step").met).toBe(true);
    expect(by("soak")).toMatchObject({ met: false, overridable: true });
    expect(by("soak").label).toMatch(/soaked 0m of the policy's 24h/);
    const refused = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to prd" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");
    expect(refused.delivery.judgement).toMatch(/soaked 0m/);

    // A Production approver overrides the soak for this version, with a reason.
    await db.recordDeliveryOverride({ productId: w.product.id, target: "prd", version: v, gate: "soak", reason: "hotfix for the outage", by: { id: "p1", name: "Avery" } });
    const out = await deliver(w.product, "prd", v);
    expect(out.state).toBe("delivered");
    expect(out.delivery.evidence.find((e) => e.key === "soak")).toMatchObject({ met: true, override: { by: "Avery", reason: "hotfix for the outage" } });
    expect(out.delivery.judgement).toContain("overridden by Avery: hotfix for the outage");
  });

  it("holds a version while an alert group its step names reads bad, naming the alert, and lets it go once the alert clears (AFK-9442)", async () => {
    const w = await world([{ gate: "alerts", groups: ["hub-server:node-disk", "cell-disk:*"] }]);
    const v = w.land(TF("alerted"), "A bucket name under an alert");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const alerts = await import("../store/bound/alert-poll");
    const source = await alerts.upsertAlertSource({ productId: w.product.id, kind: "hub_server", label: "The hub's server processes" });
    await alerts.recordAlertReading(source.id, { groupKey: "hub-server:node-disk", label: "The hub's node disk 87% full", bad: true });

    const held = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(held.evidence.find((e) => e.key === "alerts")).toMatchObject({ met: false, overridable: true, label: expect.stringMatching(/^The hub's node disk 87% full reads bad since \d{4}-\d\d-\d\d \d\d:\d\d UTC$/) });
    const refused = await confirmDelivery(w.product, held.id, { changeSet: held.changeText, what: "to prd" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");
    expect(refused.delivery.judgement).toContain("The hub's node disk 87% full reads bad");

    await alerts.recordAlertReading(source.id, { groupKey: "hub-server:node-disk", label: "The hub's node disk 70% full", bad: false });
    const out = await deliver(w.product, "prd", v);
    expect(out.state).toBe("delivered");
    expect(out.delivery.evidence.find((e) => e.key === "alerts")).toMatchObject({ met: true, label: "none of 1 alert group reads bad", detail: ["The hub's node disk 70% full: ok"] });
  });

  it("holds a fence's step while an eval ran in its cell in the last 15 minutes, and says so (AFK-9442)", async () => {
    const w = await world([{ gate: "no-eval", cell: "cell-1" }]);
    const v = w.land(TF("evals"), "A bucket name beside an eval");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const target = (await db.getDeliveryTarget(w.product.id, "prd"))!;
    const at = new Date("2026-11-23T16:00:00.000Z");
    const judge = (lastAt: string, running = false) =>
      judgeChain({
        product: w.product,
        target,
        version: v,
        prior: null,
        schedule: null,
        git: w.bare,
        at,
        alertWorld: {
          alertGroups: async () => [],
          cellName: async (id) => (id === "cell-1" ? "Dev Squad's cell" : null),
          evalsIn: async (cellId, since) => {
            expect([cellId, since]).toEqual(["cell-1", "2026-11-23T15:45:00.000Z"]);
            return [{ sessionId: "s-1", lastAt, running }];
          },
          sessionWords: async () => "AFK-1's eval",
        },
      });
    const ran = (await judge("2026-11-23T15:55:00.000Z"))!;
    expect(ran.evidence.find((e) => e.key === "no-eval:cell-1")).toMatchObject({ met: false, overridable: true, label: "an eval ran in Dev Squad's cell 5m ago: 10m to go", detail: ["AFK-1's eval: last request 2026-11-23 15:55 UTC"] });
    expect(ran.standsMs).toBe(60_000);
    const runs = (await judge("2026-11-23T15:00:00.000Z", true))!;
    expect(runs.evidence.find((e) => e.key === "no-eval:cell-1")).toMatchObject({ met: false, label: "an eval runs in Dev Squad's cell" });
    const quiet = (await judge("2026-11-23T15:40:00.000Z"))!;
    expect(quiet.evidence.find((e) => e.key === "no-eval:cell-1")).toMatchObject({ met: true, label: "no eval in Dev Squad's cell for 15m" });
  });

  it("reads the step before's own soak: line, its floor, counts and readings, in place of the default soak, each on Releases' gate lines (AFK-5515)", async () => {
    const w = await world();
    const v = w.land(TF("soaked"), "A soaked bucket name");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const stg = (await db.listDeliveryTargets(w.product.id)).find((t) => t.name === "stg")!;
    await db.putDeliveryTarget(w.product.id, "stg", { ...stg.spec, place: { installation: "Acme's staging", rung: "staging", group: "acme", url: "https://stg.example.test" } } as never);
    const { parseOpsSchedule } = await import("../ops-schedule");
    const schedule = parseOpsSchedule("```ops-schedule\nsoak: 24h\nsoak: stg 2h, rounds 3, load 500\nprobe: stg https://stg.example.test/\n```")!.schedule;
    const at = new Date(Date.now() + 60 * 60_000);
    const soakWorld = {
      rounds: async () => ({ journeys: 1, rounds: [{ round: 1, state: "passed" as const, endedAt: at.toISOString(), journeys: [] }] }),
      events: async () => [{ id: "e1", productId: w.product.id, target: "stg", version: v, kind: "load" as const, round: 1, state: "passed" as const, load: 500, memoryMib: 300, crashes: 0, stalls: 0, proof: null, toolCallId: null, error: null, startedAt: at.toISOString(), endedAt: at.toISOString() }],
      loadMissing: async () => null,
      restartRefusal: async () => null,
      placeReadings: async () => [],
      qualityTargets: async () => ({ ok: true as const, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 }, line: "" }),
      probes: async () => [{ target: "stg", url: "https://stg.example.test/", status: "200", ms: 40, at: at.toISOString(), failures: 0, failingSince: null }],
      resoaks: async () => [],
      trainAgentLimit: async () => 2 ** 30,
      eventsOfCommit: async () => [],
    };
    const prd = (await db.listDeliveryTargets(w.product.id)).find((t) => t.name === "prd")!;
    const j = (await judgeChain({ product: w.product, target: prd, version: v, prior: null, schedule, git: w.bare, at, soakWorld }))!;
    const lines = Object.fromEntries(j.evidence.filter((e) => e.key.startsWith("soak")).map((e) => [e.key, [e.label, e.met]]));
    expect(lines).toEqual({
      soak: ["soaked 1h on stg of its floor 2h: 1h to go", false],
      "soak:rounds": ["rounds: 1 of 3 passed on stg: 2 to go", false],
      "soak:load": ["load: 500 of 500 over 1 run on stg", true],
      "soak:targets": ["targets: stg has no readings past its warm-up in the soak yet", false],
      "soak:probes": ["probes: 1 of 1 answering on stg", true],
      "soak:memory": ["memory: warming up on stg: the first run after its delivery reads a cold server, 1 run to go", false],
      "soak:crashes": ["crashes: none on stg over 1 run", true],
      "soak:stalls": ["stalls: none on stg over 1 run", true],
    });
    // Its evidence stands until the floor's end comes, a minute at most.
    expect(j.standsMs).toBe(60_000);
    const { evidenceGates } = await import("../releases-gates");
    expect(evidenceGates(j.evidence.filter((e) => e.key.startsWith("soak"))).map((g) => [g.label, g.mark])).toEqual([
      ["soak: 1h of 2h on stg", "under-way"],
      ["rounds: 1 of 3 passed", "under-way"],
      ["load: 500 of 500 over 1 run", "met"],
      ["targets: no reading yet", "not-yet"],
      ["probes: 1 of 1 answering", "met"],
      ["memory: warming up", "under-way"],
      ["crashes: none over 1 run", "met"],
      ["stalls: none over 1 run", "met"],
    ]);
    // A judgement nothing hands a soak world holds the own soak, saying so.
    const blind = (await judgeChain({ product: w.product, target: prd, version: v, prior: null, schedule, git: w.bare, at }))!;
    expect(blind.evidence.filter((e) => e.key.startsWith("soak")).map((e) => [e.label, e.met])).toEqual([["soak: stg's own soak line can't be read where nothing hands this judgement a soak world", false]]);
    // A step whose step before has no line of its own soaks by the default, as before.
    const plain = (await judgeChain({ product: w.product, target: prd, version: v, prior: null, schedule: { ...schedule, soaks: [] }, git: w.bare, at, soakWorld }))!;
    expect(plain.evidence.filter((e) => e.key.startsWith("soak")).map((e) => e.label)).toEqual([expect.stringMatching(/^soaked 1h of the policy's 24h/)]);
    // A line naming build reads the build kept for the version the step's own target runs, and none where it runs none (AFK-12718).
    const asked: string[] = [], withBuild = parseOpsSchedule("```ops-schedule\nsoak: 24h\nsoak: stg 2h, rounds 3, load 500, build\n```")!.schedule;
    for (const prior of [null, { version: v } as never]) await judgeChain({ product: w.product, target: prd, version: v, prior, schedule: withBuild, git: w.bare, at, soakWorld: { ...soakWorld, eventsOfCommit: async (_p, place, commit) => (asked.push(`${place} ${commit}`), []) } });
    expect(asked).toEqual([`stg ${v}`]);

    // Releases keeps the judgement while what it read reads the same: a probe read again a minute on doesn't move it, a failing one does.
    const { judgementReads } = await import("./chain");
    const { notePlaceProbes } = await import("../store/bound/place-readings");
    const { claimSoakEvent } = await import("../store/bound/soak-events");
    const probe = { target: "stg", url: "https://stg.example.test/", status: "200", ms: 40, failed: false };
    const reads = () => judgementReads({ product: w.product, target: prd, version: v }, j);
    await notePlaceProbes(w.product.id, [probe], new Date().toISOString());
    const first = await reads();
    await notePlaceProbes(w.product.id, [probe], new Date(Date.now() + 60_000).toISOString());
    expect(await reads()).toBe(first);
    await claimSoakEvent({ productId: w.product.id, target: "stg", version: v, kind: "load", round: 1 });
    const evented = await reads();
    expect(evented).not.toBe(first);
    await notePlaceProbes(w.product.id, [{ ...probe, status: "502", failed: true }], new Date(Date.now() + 120_000).toISOString());
    expect(await reads()).not.toBe(evented);
    // A judgement by the default soak reads none of it.
    expect(JSON.parse(await judgementReads({ product: w.product, target: prd, version: v }, plain)).at(-1)).toBeNull();
  });

  it("holds a version whose replay had a step over the Q2 target at journeys-replayed, until a Production approver overrides it (AFK-4637)", async () => {
    const w = await world([{ gate: "journeys-replayed" }]);
    const pays = await db.addJourney({ productId: w.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    const v = w.land(`journeys:\n  ${pays.ref}:\n    test:\n      file: e2e/pay.spec.ts\n      name: a guest pays\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces:\n      - kind: browser\n        name: Desk\n`, "Declare the journey", ".afk/journeys.yaml");
    await db.completeJourneys(w.product.id, [pays.ref]);
    const replay = await db.startJourneyReplay({ journeyId: pays.id, repoName: "infra", sha: v, place: "stg" });
    await db.endJourneyReplay(replay.id, { state: "passed", steps: [{ title: "Pays by card", ms: 3400, waiting: false }], targetMs: 2000 });
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");

    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "journeys-replayed")).toMatchObject({
      met: false,
      overridable: true,
      label: `journeys replayed: ${pays.ref}'s step 1. Pays by card took 3.4 s on stg against ${v.slice(0, 7)}, over the 2 s Q2 target`,
    });
    expect((await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to prd" }, DO, undefined, { world: POLICY })).state).toBe("refused");

    await db.recordDeliveryOverride({ productId: w.product.id, target: "prd", version: v, gate: "journeys-replayed", reason: "the copy's cold start, not the release", by: { id: "p1", name: "Avery" } });
    const out = await deliver(w.product, "prd", v);
    expect(out.state).toBe("delivered");
    expect(out.delivery.evidence.find((e) => e.key === "journeys-replayed")).toMatchObject({ met: true, override: { by: "Avery", reason: "the copy's cold start, not the release" } });
  });

  it("holds a version on its measured gate where no reading of the step before is kept, as overridable evidence (AFK-1752)", async () => {
    const w = await world([{ gate: "targets", watch: false }]);
    const v = w.land(TF("measured"), "A measured bucket");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.filter((e) => e.key.startsWith("targets"))).toEqual([
      expect.objectContaining({ key: "targets", met: false, overridable: true, label: expect.stringMatching(/^targets: nothing signed to hold the soak to: the product has no Quality register$/) }),
    ]);
    const refused = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to prd" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");
  });

  it("reads only the after-half of a watch-only measured gate, with no before-half line (AFK-3573)", async () => {
    const w = await world([{ gate: "targets", before: false }]);
    const v = w.land(TF("watched"), "A watched bucket");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.filter((e) => e.key.startsWith("targets"))).toEqual([
      expect.objectContaining({ key: "targets:watch", met: false, label: "targets: the accepted Ops policy names no watch: to read the place over" }),
    ]);
  });

  it("holds a version on a gate kind this build has no judge for, and no override lifts it (AFK-2040)", async () => {
    // A row a later build stored, or one written past chainProblem: the judge meets a kind it has no case for.
    const w = await world([{ gate: "novel" } as unknown as DeliveryChainSpec["steps"][number]["gates"][number]]);
    const v = w.land(TF("unjudged"), "An unjudged bucket");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "novel")).toMatchObject({ met: false, overridable: false, label: expect.stringMatching(/^no judge for the novel gate/) });
    await db.recordDeliveryOverride({ productId: w.product.id, target: "prd", version: v, gate: "novel", reason: "push it through", by: { id: "p1", name: "Avery" } });
    const refused = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to prd" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");
    expect(refused.delivery.judgement).toContain("no judge for the novel gate");
  });

  it("holds a version on a stored signoff gate, retired with the held sitting (AFK-1868)", async () => {
    // set_chain refuses it now; a chain stored before still names it, and nothing judges it.
    const w = await world([{ gate: "signoff" } as unknown as DeliveryChainSpec["steps"][number]["gates"][number]]);
    const v = w.land(TF("retired"), "A bucket once signed off");
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "signoff")).toMatchObject({ met: false, overridable: false, label: expect.stringMatching(/^no judge for the signoff gate/) });
    expect(chainSpecSchema.safeParse({ artefact: "backend", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "signoff" }] }] }).success).toBe(false);
  });

  it("allows a rollback to a version the step ran before, past every gate", async () => {
    const w = await world([{ gate: "soak" }]);
    const a = w.land(TF("a"));
    expect((await deliver(w.product, "stg", a)).state).toBe("delivered");
    const b = w.land(TF("b"));
    expect((await deliver(w.product, "stg", b)).state).toBe("delivered");
    const back = await deliver(w.product, "stg", a);
    expect(back.state).toBe("delivered");
    expect(back.delivery.evidence.map((e) => e.key)).toEqual(["rollback"]);
  });

  it("reads a move to an ancestor the step never ran as a rollback, judged by every gate of its step, and takes a rollback's card (AFK-6590)", async () => {
    const w = await world([]);
    const a = w.land(TF("a"));
    expect((await deliver(w.product, "stg", a)).state).toBe("delivered");
    const b = w.land(TF("a") + QUEUE);
    expect((await deliver(w.product, "stg", b)).state).toBe("delivered");
    expect((await deliver(w.product, "prd", b)).state).toBe("delivered");
    // prd never ran a: the rollback line, and the step line after it, since the gates still hold it.
    const back = await evaluateDelivery(w.product, "prd", a, DO, POLICY);
    expect(back.evidence.map((e) => [e.key, e.met])).toEqual([
      ["rollback", true],
      ["step", true],
    ]);
    expect(back.evidence[0].label).toBe(`a rollback to ${a.slice(0, 7)}, an ancestor of ${b.slice(0, 7)}, which prd runs; prd never ran it, so every gate of the step still holds it`);
    // Its change set destroys the queue b added, so it is the user's, as a rollback's is, where a forward move under this policy would go.
    const tried = await confirmDelivery(w.product, back.id, { changeSet: back.changeText, what: "back to a" }, DO, undefined, { world: POLICY });
    expect(tried.state).toBe("refused");
    expect(tried.delivery.judgement).toMatch(/^prd's rollback is the user's \(aws_sqs_queue\.jobs in .* is destructive\), and this surface has no card to put it on$/);
    // One staging never ran is held at the step, which no approver overrides.
    const c = w.land(TF("c"));
    const d = w.land(TF("d"));
    expect((await deliver(w.product, "stg", d)).state).toBe("delivered");
    expect((await deliver(w.product, "prd", d)).state).toBe("delivered");
    const skipped = await evaluateDelivery(w.product, "prd", c, DO, POLICY);
    expect(skipped.evidence.map((e) => [e.key, e.met])).toEqual([
      ["rollback", true],
      ["step", false],
    ]);
  });

  it("reads a rollback past a floor its step declares, refuses afk's own and cards anyone's, and leaves a forward delivery alone (AFK-11123)", async () => {
    const w = await world([]);
    // The floor is the commit after the baseline: prd may not go back to anything before it.
    const floor = w.land(TF("a"));
    const chain = (await db.listDeliveryChains(w.product.id)).find((c) => c.name === "infra")!;
    const [stg, prd] = chain.spec.steps;
    await db.putDeliveryChain(w.product.id, "infra", { ...chain.spec, steps: [stg, { ...prd, rollbackFloors: [{ release: floor, why: "below it the bucket's logs go nowhere" }] }] }, "infra", w.baseline);
    const b = w.land(TF("b"));
    const ROLLING = policy(["soak: 24h", "deliver: stg by do, ops_manager", "deliver: prd by do, ops_manager", "rollback: prd"].join("\n"));
    const AFK = { sessionId: null, job: "afk" };
    const go = async (target: string, v: string, who: typeof DO | typeof AFK = DO) => {
      const d = await evaluateDelivery(w.product, target, v, who, ROLLING);
      return { d, o: await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: `to ${short(v)}` }, who, undefined, { world: ROLLING }) };
    };
    const short = (v: string) => v.slice(0, 7);
    for (const v of [w.baseline, floor, b]) expect((await go("stg", v)).o.state).toBe("delivered");
    // Forward moves read no floor: prd takes the baseline, then b, past the floor upward.
    for (const v of [w.baseline, b]) {
      const { d, o } = await go("prd", v);
      expect(d.evidence.map((e) => e.key)).not.toContain(`rollback-floor:${floor}`);
      expect(o.state).toBe("delivered");
    }
    // Back to the floor itself crosses nothing: prd never ran it, so the step's gates hold it, and nothing else.
    const toFloor = await evaluateDelivery(w.product, "prd", floor, DO, ROLLING);
    expect(toFloor.evidence.map((e) => e.key)).toEqual(["rollback", "step"]);
    // Below it, the version prd ran just before b, is past the floor: afk's own rollback is refused with its line, and a session's is the user's, the line its reason.
    const LINE = `a rollback of prd to ${short(w.baseline)} goes past its floor ${short(floor)}: below it the bucket's logs go nowhere`;
    const afk = await go("prd", w.baseline, AFK);
    expect(afk.d.evidence.find((e) => e.key === `rollback-floor:${floor}`)).toEqual({ key: `rollback-floor:${floor}`, label: LINE, met: false, overridable: false, informs: true });
    expect(afk.o.state).toBe("refused");
    expect(afk.o.delivery.judgement).toBe(`${LINE}: afk doesn't roll back past a declared floor, so the ops manager rolls prd forward, or puts a rollback to the user`);
    const theirs = await go("prd", w.baseline);
    expect(theirs.o.state).toBe("refused");
    expect(theirs.o.delivery.judgement).toBe(`prd's rollback is the user's (${LINE}), and this surface has no card to put it on`);
  }, GIT_HEAVY_BOUND);

  it("declares a step's rollback floors in its own repo or the one its target runs at a pin, and says them on the card (AFK-11123)", async () => {
    const w = await world([]);
    const targets = await db.listDeliveryTargets(w.product.id);
    const floored = (rollbackFloors: DeliveryChainSpec["steps"][number]["rollbackFloors"]): DeliveryChainSpec => ({ artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [], rollbackFloors }] });
    expect(chainProblem("infra", floored([{ release: "23889c7c", why: "a hub before it packs deploy/ whole" }]), targets, [])).toBeNull();
    expect(chainProblem("infra", floored([{ release: "23889c7c", repo: "afk", why: "x" }]), targets, [])).toBe("prd's rollback floor 23889c7 names afk, which prd neither delivers nor runs at a pin: a floor is a commit of infra");
    expect(chainProblem("infra", floored([{ release: "23889c7c", why: "x" }, { release: "23889c7c", repo: "infra", why: "y" }]), targets, [])).toBe("prd names the rollback floor infra@23889c7c twice");
    expect(chainSpecSchema.safeParse(floored([{ release: "main", why: "x" }])).success).toBe(false);
    expect(describeChain("infra", floored([{ release: "23889c7c", why: "a hub before it packs deploy/ whole" }]))[2]).toBe("2. prd needs: passed stg; never rolled back past 23889c7 (a hub before it packs deploy/ whole)");
  });

  it("runs a step's checks from what it runs, or its signed baseline, and a target in no chain as before", async () => {
    const w = await world();
    const stg = (await db.getDeliveryTarget(w.product.id, "stg"))!;
    expect((await contextFor(w.product, stg, w.baseline, [])).checksFrom).toBe(w.baseline);
    const v = w.land(TF("four"));
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");
    expect((await contextFor(w.product, stg, v, [])).checksFrom).toBe(v);
    await db.removeDeliveryChain(w.product.id, "infra");
    expect((await contextFor(w.product, stg, v, [])).checksFrom).toBeNull();
    const plain = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(plain.evidence).toEqual([]);
  });

  it("holds a version's floor against the build another chain's app has on sale, as overridable evidence", async () => {
    const floor = [{ gate: "floor" as const, target: "till", from: "contracts/floor.json#minimumBuild" }];
    const w = await world(floor);
    const targets = await db.listDeliveryTargets(w.product.id);
    expect(chainProblem("x", { artefact: "x", steps: [{ target: "stg", gates: [{ gate: "floor", target: "prd", from: "a.json#b" }] }] }, targets, [])).toMatch(/a terraform target: a floor is held against an app-store target/);
    expect(chainProblem("x", { artefact: "x", steps: [{ target: "stg", gates: [{ gate: "floor", target: "nope", from: "a.json#b" }] }] }, targets, [])).toMatch(/there is no delivery target nope/);
    expect(chainProblem("x", { artefact: "x", steps: [{ target: "stg", gates: [{ gate: "targets", before: false, watch: false }] }] }, targets, [])).toMatch(/names before: false and watch: false, so it reads nothing/);
    expect(chainProblem("x", { artefact: "x", steps: [{ target: "stg", gates: [{ gate: "targets", before: false }] }] }, targets, [])).toBeNull();

    // No floor in the version fails closed.
    const bare = w.land(TF("six"));
    expect((await deliver(w.product, "stg", bare)).state).toBe("delivered");
    const unread = await evaluateDelivery(w.product, "prd", bare, DO, POLICY);
    expect(unread.evidence.find((e) => e.key === "floor:till")).toMatchObject({ met: false, label: expect.stringMatching(/contracts\/floor.json isn't in/) });

    w.land(JSON.stringify({ minimumBuild: 120 }), "Raise the till floor to 120", "contracts/floor.json");
    const v = w.land(TF("seven"));
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");

    // Nothing on sale yet: no store install to strand.
    const none = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(none.evidence.find((e) => e.key === "floor:till")).toMatchObject({ met: true, label: expect.stringMatching(/nothing of com.example.till \(till\) is on sale/) });

    // The App Store sells 110: a floor of 120 would refuse every store install.
    setAscStubForTests({ "com.example.till": "110" });
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "floor:till")).toMatchObject({ met: false, overridable: true, detail: ["contracts/floor.json#minimumBuild at " + v.slice(0, 7) + " reads 120"] });
    const refused = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to prd" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");
    expect(refused.delivery.judgement).toMatch(/floor 120 is above build 110, which the App Store sells of com.example.till/);

    // The app's chain puts 121 on sale, and the backend may follow.
    setAscStubForTests({ "com.example.till": "121" });
    const out = await deliver(w.product, "prd", v);
    expect(out.state).toBe("delivered");
    expect(out.delivery.evidence.find((e) => e.key === "floor:till")?.label).toMatch(/floor 120: the App Store sells build 121/);
  }, GIT_HEAVY_BOUND);

  it("gates the code a target runs from another repo, from the pin at what it runs to the pin at the version (AFK-1327)", async () => {
    const w = await pinned();
    await pause(10);
    const a1 = w.land("app", "install.sh", "#!/bin/sh\nopen the door\n", "Open the door");
    const d1 = w.land("deploy", "afk.commit", `${a1}\n`, "Move the app to a1");

    // Both repos' commits are read from what the hub runs, and, landed with no Verify, named to the range review.
    const j = await w.judge(d1);
    const verified = j.evidence.find((e) => e.key === "verified")!;
    expect(verified).toMatchObject({ met: true, label: expect.stringMatching(/1 commit since .* and 1 commit of app since .*: 2 read by the range review$/) });
    expect(verified.detail?.some((l) => /^app .* Open the door — not verified at its Do/.test(l))).toBe(true);
    expect(j.askRange?.ranges.map((r) => [r.repo, r.unverified?.map((c) => c.sha)])).toEqual([
      ["deploy", [d1]],
      ["app", [a1]],
    ]);

    // A pin that can't be read fails closed.
    const d2 = w.land("deploy", "afk.commit", "not a commit\n", "Break the pin");
    const broken = (await w.judge(d2)).evidence.find((e) => e.key === "verified")!;
    expect(broken).toMatchObject({ met: false, label: expect.stringMatching(/afk.commit at .* names no commit of app/) });
  }, GIT_HEAVY_BOUND);

  it("forks nothing to judge a version against the same prior again, its git kept between full commits (AFK-10005)", async () => {
    const w = await pinned();
    // The hub also runs app's image at the commit release.json names, and its step reads the journeys too.
    const t = (await db.getDeliveryTarget(w.product.id, "hub"))!;
    await db.putDeliveryTarget(w.product.id, "hub", { ...(t.spec as HelmTargetSpec), images: { repo: "app", from: { hub: "release.json#commit" } } });
    await db.putDeliveryChain(w.product.id, "hub", { artefact: "hub", steps: [{ target: "hub", gates: [{ gate: "verified" }, { gate: "range" }, { gate: "journeys-accepted" }, { gate: "journeys-replayed" }] }] }, "deploy", w.d0);
    await pause(10);
    const a1 = w.land("app", "install.sh", "#!/bin/sh\nopen the door\n", "Open the door");
    w.land("deploy", "afk.commit", `${a1}\n`, "Move the app to a1");
    const d1 = w.land("deploy", "release.json", `{"commit": "${a1.slice(0, 9)}"}\n`, "Build the hub at a1");
    const target = (await db.getDeliveryTarget(w.product.id, "hub"))!;
    const judge = async () => (await judgeChain({ product: w.product, target, version: d1, prior: await db.lastDelivered(w.product.id, "hub"), schedule: null, git: w.bares.deploy }))!;
    const first = await judge();
    expect(first.evidence.find((e) => e.key === "verified")).toMatchObject({ met: true });

    // As a gate that counts time brings each minute: the same version against the same prior.
    const log = path.join(sandbox.home, `git-${w.product.slug}.log`);
    const counting = path.join(sandbox.home, `git-${w.product.slug}.sh`);
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${log}'\nexec git "$@"\n`, { mode: 0o755 });
    writeFileSync(log, "");
    process.env.AFK_GIT = counting;
    try {
      const again = await judge();
      expect(again.evidence).toEqual(first.evidence);
      expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual([]);
    } finally {
      delete process.env.AFK_GIT;
    }
  }, GIT_HEAVY_BOUND);

  it("judges an image commit that was off main on main once it lands, never keeping the refusal (AFK-10005)", async () => {
    const w = await pinned();
    const t = (await db.getDeliveryTarget(w.product.id, "hub"))!;
    const target = { spec: { ...(t.spec as HelmTargetSpec), images: { repo: "app", from: { hub: "release.json#commit" } } } };
    const a1 = w.land("app", "install.sh", "#!/bin/sh\nopen the door\n", "Open the door");
    // A commit afk's copy holds on a branch, not on main.
    const appTree = path.join(sandbox.home, `branch-${w.product.slug}`);
    git(sandbox.home, "clone", "-q", w.bares.app, appTree);
    const side = commit(appTree, "install.sh", "#!/bin/sh\nclose the door\n", "Close the door");
    git(w.bares.app, "fetch", "-q", appTree, "+HEAD:refs/heads/side");
    w.land("deploy", "afk.commit", `${a1}\n`, "Move the app to a1");
    const d1 = w.land("deploy", "release.json", `{"commit": "${side}"}\n`, "Build the hub off main");
    const ask = { product: w.product, repo: "deploy", git: w.bares.deploy, version: d1, target };
    expect(await buildPlaces(ask)).toMatch(/isn't on app's main/);
    // It lands: main moves to it.
    git(w.bares.app, "fetch", "-q", appTree, "+HEAD:refs/heads/main");
    expect(await buildPlaces(ask)).toEqual([
      { repo: "deploy", bare: w.bares.deploy, sha: d1 },
      // The image's commit stands in for the pin's, as the oldest the build runs.
      { repo: "app", bare: w.bares.app, sha: side, pinned: { sha: a1, pin: "afk.commit", from: ["release.json#commit"] } },
    ]);
  }, GIT_HEAVY_BOUND);

  it("reads a range longer than a thousand commits whole, in both repos, so none meets the gates unjudged (AFK-2299)", async () => {
    const w = await pinned();
    const a = w.empties("app", 1001);
    w.empties("deploy", 1000);
    const d = w.land("deploy", "afk.commit", `${a}\n`, "Move the app past a thousand commits");

    const j = await w.judge(d);
    expect(j.evidence.find((e) => e.key === "verified")).toMatchObject({ met: true, label: expect.stringMatching(/^1001 commits since .* and 1001 commits of app since .*: 2002 read by the range review$/) });
    expect(j.askRange?.ranges.map((r) => [r.repo, r.commits, r.unverified?.length])).toEqual([
      ["deploy", 1001, 1001],
      ["app", 1001, 1001],
    ]);
  }, GIT_HEAVY_BOUND);

  it("counts a role's past pass that replaced a fail only in a range that holds its fix", async () => {
    const w = await pinned();
    const [a1, a2] = w.landAll("app", [
      ["install.sh", "#!/bin/sh\nopen the door\n", "Open the door"],
      ["install.sh", "#!/bin/sh\nclose the door\n", "Close the door"],
    ]);
    const [d1, d2] = w.landAll("deploy", [
      ["afk.commit", `${a1}\n`, "Move the app to a1"],
      ["afk.commit", `${a2}\n`, "Move the app to a2"],
    ]);
    const verdict = (repo: string, sha: string, fixedBy: string | null = null) =>
      db.recordVerdict({ productId: w.product.id, repo, sha, role: "security_lead", verdict: "pass", note: "fine", sessionId: "review", fixedBy, replacedNote: fixedBy ? "opens the door to anyone" : null });
    for (const [repo, sha] of [["app", a2], ["deploy", d1], ["deploy", d2]]) await verdict(repo, sha);
    await verdict("app", a1, a2);
    // A range that holds the fix reads a1's pass; one that stops at d1 reads the fail it replaced, for the range review.
    const toD2 = (await w.judge(d2)).evidence.find((e) => e.key === "verified")!;
    expect(toD2.label).toMatch(/: 4 passed by the roles before per-commit review retired$/);
    const toD1 = (await w.judge(d1)).evidence.find((e) => e.key === "verified")!;
    expect(toD1.label).toMatch(/: 1 passed by the roles before per-commit review retired and 1 read by the range review$/);
    expect(toD1.detail?.find((l) => l.startsWith("app"))).toMatch(/failed by Security lead: opens the door to anyone \(its fix \w{7} isn't in this range\)$/);
  }, GIT_HEAVY_BOUND);

  it("says itself on the card, step by step", () => {
    expect(describeChain("backend", { artefact: "backend", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }, { gate: "tool", tool: "replay" }] }] })).toEqual([
      "backend: backend, the workshop then stg then prd",
      "1. stg needs: on main",
      "2. prd needs: passed stg; soaked the Ops policy's soak: on the step before, or met that step's own soak: line; a passing replay on prd",
      "a rollback to a version a step ran before passes every gate but who may deliver; a Production approver may override a gate other than a skipped step, and the override is recorded",
      "on afk's Zot each step keeps what it runs and the 3 versions it ran before, and a verified delivery frees the rest",
    ]);
    expect(describeChain("backend", { artefact: "backend", steps: [{ target: "stg", gates: [{ gate: "targets", watch: false }] }, { target: "prd", gates: [{ gate: "targets" }] }] }).slice(1, 3)).toEqual([
      "1. stg needs: on main; ran on the step before for the Ops policy's soak: within the Quality register's targets",
      "2. prd needs: passed stg; ran on the step before for the Ops policy's soak: within the Quality register's targets, and the place has been within them for the watch: since this step's last delivery",
    ]);
    expect(describeChain("backend", { artefact: "backend", steps: [{ target: "stg", gates: [{ gate: "targets", before: false }] }] })[1]).toBe(
      "1. stg needs: on main; the place has been within the Quality register's targets for the Ops policy's watch: since this step's last delivery",
    );
    expect(describeChain("backend", { artefact: "backend", steps: [{ target: "stg", gates: [] }], rollback: 1 }).at(-1)).toBe(
      "on afk's Zot each step keeps what it runs and the 1 version it ran before, and a verified delivery frees the rest",
    );
  });
});

/** A release run of a check at a commit, ended as `state` (AFK-11878): kind `release`, no landing; `failed` names its failing files. */
async function releaseRun(productId: string, { repo, sha }: { repo: string; sha: string }, state: "passed" | "failed" | "skipped" | "interrupted" | "timed_out" | "error" | "running", o: { check?: string; failed?: string[]; trigger?: "release" | "listed" | "schedule" } = {}) {
  const run = await db.startCheckRun({ productId, repoName: repo, landingId: null, name: o.check ?? "suite", trigger: o.trigger ?? "release", sha });
  if (state !== "running") await db.finishCheckRun(run.id, state, `the run ${state}`);
  if (o.failed) await db.recordReleaseFailures(run.id, o.failed);
  return run;
}

describe("a chain's check gate (AFK-11878)", () => {
  const CHECK = [{ gate: "check" as const, check: "suite", repo: "infra" }];

  it("holds prd until the check passed whole at the version, and one evaluation starts the run a later one reads", async () => {
    started.length = 0;
    const w = await world(CHECK);
    const v = w.land(TF("one"));
    expect((await deliver(w.product, "stg", v)).state).toBe("delivered");

    const first = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(started).toEqual([`infra/suite@${v}`]);
    const line = first.evidence.find((e) => e.key === "check:infra/suite")!;
    expect(line).toMatchObject({ met: false, overridable: true });
    expect(line.label).toMatch(new RegExp(`^Whole suite is running at infra ${v.slice(0, 7)}, since \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC$`));
    expect(line.untilReevaluated).toBeUndefined();

    // Its run, as the place records it, serves the next evaluation: nothing starts again.
    const run = await releaseRun(w.product.id, { repo: "infra", sha: v }, "running");
    const second = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(started).toHaveLength(1);
    expect(second.evidence.find((e) => e.key === "check:infra/suite")!.label).toMatch(/^Whole suite is running at infra /);

    await db.finishCheckRun(run.id, "passed", "ok");
    const met = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(met.evidence.find((e) => e.key === "check:infra/suite")).toMatchObject({ met: true });
    expect(met.evidence.find((e) => e.key === "check:infra/suite")!.label).toMatch(new RegExp(`^Whole suite passed at infra ${v.slice(0, 7)}, `));
    expect(started).toHaveLength(1);
  });

  it("is met by no run but a whole one of that check at that commit: not another commit's, a listed one, a landing's or a schedule's", async () => {
    const w = await world(CHECK);
    const v = w.land(TF("one"));
    const later = w.land(TF("two"));
    await deliver(w.product, "stg", v);
    await releaseRun(w.product.id, { repo: "infra", sha: later }, "passed");
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "passed", { trigger: "listed" });
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "passed", { trigger: "schedule" });
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "passed", { check: "guards" });
    const target = (await db.getDeliveryTarget(w.product.id, "prd"))!;
    const judge = async () => (await judgeChain({ product: w.product, target, version: v, prior: null, schedule: null, git: w.bare }))!;
    const unmet = await judge();
    expect(unmet.evidence.find((e) => e.key === "check:infra/suite")).toMatchObject({ met: false, untilReevaluated: true });
    expect(unmet.checks).toEqual([{ repo: "infra", check: "suite", shas: [v], ask: [v] }]);

    await releaseRun(w.product.id, { repo: "infra", sha: v }, "passed");
    const met = await judge();
    expect(met.evidence.find((e) => e.key === "check:infra/suite")).toMatchObject({ met: true });
    expect(met.checks).toEqual([{ repo: "infra", check: "suite", shas: [v], ask: [] }]);
  });

  it("runs again what the line lost, up to three at a commit, then holds; a red run holds and never runs again", async () => {
    const w = await world(CHECK);
    const v = w.land(TF("one"));
    await deliver(w.product, "stg", v);
    const target = (await db.getDeliveryTarget(w.product.id, "prd"))!;
    const judge = async () => (await judgeChain({ product: w.product, target, version: v, prior: null, schedule: null, git: w.bare }))!;
    const line = async () => {
      const j = await judge();
      return { line: j.evidence.find((e) => e.key === "check:infra/suite")!, ask: j.checks![0].ask };
    };
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "interrupted");
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "timed_out");
    expect(await line()).toMatchObject({ line: { met: false, label: expect.stringMatching(/was lost at infra \w{7} \(2 of 3, the last timed out\): evaluating the step runs it again/) }, ask: [v] });
    const third = await releaseRun(w.product.id, { repo: "infra", sha: v }, "error");
    const held = await line();
    expect(held.ask).toEqual([]);
    expect(held.line.label).toContain(`was lost 3 times at infra ${v.slice(0, 7)}, so it holds and afk tells the tech lead: ${third.id.slice(0, 8)} ended in error`);

    const red = w.land(TF("red"));
    await deliver(w.product, "stg", red);
    const run = await releaseRun(w.product.id, { repo: "infra", sha: red }, "failed", { failed: ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"] });
    await db.markReleaseIncident(run.id, "FIX-9");
    const j = (await judgeChain({ product: w.product, target, version: red, prior: null, schedule: null, git: w.bare }))!;
    expect(j.evidence.find((e) => e.key === "check:infra/suite")).toMatchObject({ met: false, label: `Whole suite failed at infra ${red.slice(0, 7)} in 3 test files (FIX-9)` });
    expect(j.checks![0].ask).toEqual([]);
  });

  it("frees staging for a newer build once prd's check went red at staging's candidate, unless its line is overridden", async () => {
    const w = await world(CHECK);
    const v = w.land(TF("one"));
    await deliver(w.product, "stg", v);
    const [chain] = await db.listDeliveryChains(w.product.id);
    const stg = (await db.getDeliveryTarget(w.product.id, "stg"))!;
    const never = async () => false;
    expect(await stagingHold(w.product, { chain, staging: stg, next: "prd" }, never)).toMatchObject({ free: false });
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "failed");
    expect(await stagingHold(w.product, { chain, staging: stg, next: "prd" }, never)).toMatchObject({ free: true, why: `prd's whole suite failed at infra ${v.slice(0, 7)}, so it won't take ${v.slice(0, 7)}` });
    // A Production approver's override of the line lets the candidate on, so staging keeps it.
    await db.recordDeliveryOverride({ productId: w.product.id, target: "prd", version: v, gate: "check:infra/suite", reason: "a flaky test", by: { id: "p1", name: "Laurence" } });
    expect(await stagingHold(w.product, { chain, staging: stg, next: "prd" }, never)).toMatchObject({ free: false });
  });

  it("holds prd on a run skipped for a need that failed, asks no run again, and frees staging", async () => {
    const w = await world(CHECK);
    const v = w.land(TF("one"));
    await deliver(w.product, "stg", v);
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "skipped", { failed: [] });
    const j = (await judgeChain({ product: w.product, target: (await db.getDeliveryTarget(w.product.id, "prd"))!, version: v, prior: null, schedule: null, git: w.bare }))!;
    const [chain] = await db.listDeliveryChains(w.product.id);
    const hold = await stagingHold(w.product, { chain, staging: (await db.getDeliveryTarget(w.product.id, "stg"))!, next: "prd" }, async () => false);
    expect({ line: j.evidence.find((e) => e.key === "check:infra/suite"), ask: j.checks![0].ask, free: hold.free }).toMatchObject({
      line: { met: false, label: `Whole suite was skipped at infra ${v.slice(0, 7)}: a check it needs failed` },
      ask: [],
      free: true,
    });
  });

  it("starts the run of a gate prd gained after it was evaluated, adding its line once, with no press (AFK-12481)", async () => {
    started.length = 0;
    const w = await world([]);
    const v = w.land(TF("one"));
    await deliver(w.product, "stg", v);
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.some((e) => e.key.startsWith("check:"))).toBe(false);
    const [chain] = await db.listDeliveryChains(w.product.id);
    await db.putDeliveryChain(w.product.id, "infra", { ...chain.spec, steps: [chain.spec.steps[0], { target: "prd", gates: CHECK }] }, "infra", chain.baseline);

    expect(await refreshCheckLines(w.product.id, POLICY)).toEqual([d.id]);
    expect(started).toEqual([`infra/suite@${v}`]);
    const now = (await db.getDelivery(d.id))!;
    expect(now.evidence.map((e) => e.key)).toEqual([...d.evidence.map((e) => e.key), "check:infra/suite"]);
    const line = now.evidence.find((e) => e.key === "check:infra/suite")!;
    expect(line).toMatchObject({ met: false, label: expect.stringMatching(new RegExp(`^Whole suite is running at infra ${v.slice(0, 7)}, since `)) });
    expect(line.untilReevaluated).toBeUndefined();
    // Added once: two refreshes at once, or a later one, never add it again.
    expect(await db.addEvaluatedLine(d.id, line)).toBe(false);
  });

  it("records a Production approver's override with its reason, and asks no run for it", async () => {
    started.length = 0;
    const w = await world(CHECK);
    const v = w.land(TF("one"));
    await deliver(w.product, "stg", v);
    await releaseRun(w.product.id, { repo: "infra", sha: v }, "failed");
    await db.recordDeliveryOverride({ productId: w.product.id, target: "prd", version: v, gate: "check:infra/suite", reason: "a flaky test, fixed in FIX-3", by: { id: "p1", name: "Laurence" } });
    const d = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "check:infra/suite")).toMatchObject({ met: true, override: { by: "Laurence", reason: "a flaky test, fixed in FIX-3" } });
    expect(started).toEqual([]);
  });

  it("names a check of the chain's repo or one its target runs, words it as row 6, and runs at the pinned commit", async () => {
    const w = await world();
    const targets = await db.listDeliveryTargets(w.product.id);
    const spec: DeliveryChainSpec = { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "check", check: "suite", repo: "afk" }] }] };
    const with_ = (gates: DeliveryChainSpec["steps"][number]["gates"]): DeliveryChainSpec => ({ ...spec, steps: [spec.steps[0], { target: "prd", gates }] });
    expect([
      chainProblem("other", spec, targets, []),
      chainSpecSchema.safeParse(with_([{ gate: "check", check: "Suite!", repo: "afk" }])).success,
      describeChain("infra", with_(CHECK))[2],
      chainProblem("other", with_([...CHECK, ...CHECK]), targets, []),
    ]).toEqual([
      "prd's check suite names afk, which prd neither delivers nor runs at a pin or builds images from: a whole check runs at the commit of infra the version runs",
      false,
      "2. prd needs: passed stg; suite passed whole at the commit of infra it runs",
      "prd names check:infra/suite twice",
    ]);

    // A hub that runs an app at a pin: the gate runs at the app's commit the pin names, never the deploy repo's.
    const p = await pinned();
    const a1 = p.land("app", "install.sh", "#!/bin/sh\necho 1\n", "The app moves");
    const d1 = p.land("deploy", "afk.commit", `${a1}\n`, "Pin the app's move");
    const [chain] = await db.listDeliveryChains(p.product.id);
    await db.putDeliveryChain(p.product.id, "hub", { ...chain.spec, steps: [{ target: "hub", gates: [{ gate: "check", check: "suite", repo: "app" }] }] }, "deploy", chain.baseline);
    const j = await p.judge(d1);
    expect(j.checks).toEqual([{ repo: "app", check: "suite", shas: [a1], ask: [a1] }]);
    expect(j.evidence.find((e) => e.key === "check:app/suite")!.label).toBe(`Whole suite hasn't run at app ${a1.slice(0, 7)} yet: evaluating the step starts it`);
  }, GIT_HEAVY_BOUND);
});

describe("a chain's tool gate (AFK-12231)", () => {
  it("names when the call passed and how long before the reading, and the moment it looks back from, in the gate lines' one form", async () => {
    const w = await world([{ gate: "tool", tool: "backup" }]);
    const v = w.land(TF("with-a-backup"));
    const prd = (await db.listDeliveryTargets(w.product.id)).find((t) => t.name === "prd")!;
    const judge = async (at: Date) => (await judgeChain({ product: w.product, target: prd, version: v, prior: null, schedule: null, git: w.bare, at }))!.evidence.find((e) => e.key.startsWith("tool:"))!;
    const before = new Date(Date.now() + 60_000);
    expect(await judge(before)).toMatchObject({ met: false, label: `no passing backup on prd since ${utcWords(before.getTime() - 24 * 3_600_000)}: call the tool, then deliver again` });
    const call = await db.recordToolCall({ productId: w.product.id, tool: "backup", step: "prd", args: {}, command: [], sessionId: null, job: null, state: "ok" });
    const later = new Date(Date.parse(call.endedAt!) + 2 * 3_600_000);
    expect(await judge(later)).toMatchObject({ met: true, label: `backup passed on prd at ${utcWords(call.endedAt!)}, 2h before this reading` });
  });
});
