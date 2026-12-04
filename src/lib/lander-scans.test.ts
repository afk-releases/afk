/**
 * The lander's work that only reads main (AFK-4974): the security lead's
 * scans, the public guard, the drift read, scheduled checks and the docs
 * export's staging each run in a clone of their own, so a landing whose
 * checks never end holds none of them up, and none shares a clone a
 * landing writes.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeClients from "./store/bound/clients";
import * as storeDocs from "./store/bound/docs";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeVulnerabilities from "./store/bound/vulnerabilities";
import type { CheckContext, CheckPlace } from "./check-place";
import { driftOf, guardPublication, holdLanding, LEFT_READ_MS, queueScheduledCheck, requestLanding, scanPublic, syncDocsStore } from "./lander";
import { LANDER_ROOT } from "./repo-path";
import { AUTHOR, CELL_SCAN_BLOCK, commit, fakePlace, git, push, viaApp, world } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468).
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

/**
 * A place whose landing check `suite` never ends until the case lets it, so
 * the repo's train holds a car for as long as the case runs; a scan named
 * `security-scan` reads one HIGH finding, and every scan says which clone
 * it was given.
 */
function stuckPlace() {
  const inner = fakePlace();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: (ctx: CheckContext) => void;
  const checking = new Promise<CheckContext>((r) => (entered = r));
  const scanned: CheckContext[] = [];
  const scheduled: CheckContext[] = [];
  let releaseNightly!: () => void;
  const nightlyGate = new Promise<void>((r) => (releaseNightly = r));
  const place: CheckPlace = {
    ...inner,
    run: async (ctx, file, checks) => {
      if (checks.some((c) => c.name === "suite")) {
        entered(ctx);
        await gate;
      }
      // A scheduled check holds its clone until the case lets it go.
      if (checks.some((c) => c.name === "nightly")) {
        scheduled.push(ctx);
        expect(existsSync(ctx.clone)).toBe(true);
        await nightlyGate;
      }
      return await inner.run(ctx, file, checks);
    },
    scan: async (on, spec) => {
      if (!("checkout" in on)) return await inner.scan(on, spec);
      scanned.push(on.checkout);
      // The clone the scan was given still holds main as it was read.
      expect(existsSync(on.checkout.clone)).toBe(true);
      return spec.name === "security-scan" ? { state: "passed", output: `INFO\tscanning\n${CELL_SCAN_BLOCK}` } : await inner.scan(on, spec);
    },
  };
  return { place, release, checking, scanned, scheduled, releaseNightly };
}

/** Within `ms`, or the reason it didn't come. */
const within = <T,>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} didn't end within ${ms} ms`)), ms))]);

/** A landing on the world's repo, confirmed and left running. */
async function startLanding(productId: string, branch: string) {
  const role = await storeSessions.createSession("product", productId, "Role");
  const req = { productId, repoName: "app", sessionId: role.id, ref: "AFK-4974", todoRef: "AFK-4974", branch };
  const first = await requestLanding(req);
  if (!("preview" in first)) throw new Error("the first call should only preview");
  const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
  if (!("landing" in second)) throw new Error("the confirming call should land");
  return second.landing;
}

const CHECKS = "image: alpine:3\nchecks:\n  suite: echo fine\n  nightly: { run: echo night, on: schedule, every: 24h }\n";

/**
 * A world whose one landing is held on its `suite` check until the case
 * ends, once `before` has made what main carries: the train holds its car
 * the whole case.
 */
async function heldWorld(files: Record<string, string> = {}, before: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown> | unknown = () => {}) {
  const stuck = stuckPlace();
  const w = await world({ ".afk/checks.yaml": CHECKS, ...files }, stuck.place);
  await before(w);
  commit(w.work, "held.txt", "held\n", "Held");
  push(w.bare, w.work, "AFK-4974", "held");
  const landing = await startLanding(w.product.id, "held");
  // Let the landing go once the case ends, so nothing it holds outlives it.
  onTestFinished(async () => {
    stuck.releaseNightly();
    stuck.release();
    await holdLanding(landing.id, 30_000);
  });
  const landed = await within(stuck.checking, 30_000, "the landing's check");
  expect((await storeLandings.getLanding(landing.id))?.state).toBe("running");
  return { ...w, stuck, landing, landed };
}

describe("lander work that only reads main runs beside a landing that never ends (AFK-4974)", () => {
  it("scans every source of a due product, records each, and wakes the security lead about a HIGH finding, in a clone no landing writes", async () => {
    const w = await heldWorld();
    const { stuck, landing, landed } = w;

    const product = await storeProducts.setProductRole(w.product.id, "security_lead", true);
    const { productSources, sweepVulnMonitor } = await import("./vuln-monitor-sweep");
    const woken: string[] = [];
    const tick = sweepVulnMonitor(new Date(), { sources: productSources, wakeRole: async (id) => (woken.push(id), { ok: true, sessionId: "s" }) });
    await within(tick, 20_000, "the monitor's tick");

    // Every source of the product scanned and recorded, and the HIGH finding woke the role once.
    const scans = await storeVulnerabilities.listVulnerabilityScans(product.id);
    expect(scans.map((s) => [s.source, s.ok])).toEqual([["repo:app", true]]);
    expect((await storeVulnerabilities.unwokenVulnerabilities(product.id, ["HIGH"])).length).toBe(0);
    expect(woken).toEqual([product.id]);
    // The landing is still on its check, its car still on the train.
    expect((await storeLandings.getLanding(landing.id))?.state).toBe("running");

    // The scan's clone was its own: neither the lander's clone nor a landing's tree, and gone once the scan ended.
    const [scan] = stuck.scanned.filter((c) => c.landingId === null);
    expect(scan.clone).not.toBe(landed.clone);
    expect(scan.clone).not.toBe(path.join(LANDER_ROOT, product.slug, "app"));
    expect(path.basename(scan.clone)).toMatch(/^read-app-/);
    expect(existsSync(scan.clone)).toBe(false);
    expect(scan.sha).toBe(scan.mainSha);
  });

  it("guards a repo's whole main for scan_public while a landing is on its check, each call in a clone of its own, and removes what an ended server left", async () => {
    const w = await heldWorld();
    const { stuck } = w;
    // Two calls at once, each in a clone of its own.
    const [one, two] = await within(Promise.all([scanPublic(w.product, w.product.repos[0]), scanPublic(w.product, w.product.repos[0])]), 20_000, "scan_public");
    expect([one.secrets.state, two.secrets.state]).toEqual(["passed", "passed"]);
    expect(one.sha).toBe(git(w.bare, "rev-parse", "main"));
    const clones = stuck.scanned.filter((c) => c.landingId === null).map((c) => c.clone);
    expect(clones).toHaveLength(2);
    expect(new Set(clones).size).toBe(2);

    // What a server that ended mid-read left behind goes at the next read; one a job may still hold stays.
    const trees = path.join(LANDER_ROOT, w.product.slug, ".trees");
    const left = path.join(trees, "read-app-left01");
    const recent = path.join(trees, "read-app-recent");
    mkdirSync(left, { recursive: true });
    mkdirSync(recent, { recursive: true });
    const old = (Date.now() - LEFT_READ_MS - 60_000) / 1000;
    utimesSync(left, old, old);
    await within(scanPublic(w.product, w.product.repos[0]), 20_000, "scan_public");
    expect(existsSync(left)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  it("guards a publication at the sha it is given, its tree and its messages, with nothing checked out", async () => {
    const tag = Math.random().toString(36).slice(2, 7);
    await storeClients.createClient(`Quokkaware ${tag}`);
    const w = await heldWorld({}, async (w) => {
      await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
      // A commit on main whose file and message both name another client.
      writeFileSync(path.join(w.repo.localPath, "credits.txt"), `Thanks to quokkaware-${tag}.\n`);
      git(w.repo.localPath, "add", "credits.txt");
      git(w.repo.localPath, ...AUTHOR, "commit", "-qm", `Credit Quokkaware ${tag}`);
      git(w.work, "pull", "-q");
    });
    const sha = git(w.repo.localPath, "rev-parse", "HEAD");
    const guard = await within(guardPublication(w.product, w.repo, null, sha), 20_000, "the publish guard");
    expect(guard.sha).toBe(sha);
    expect(guard.names.map((f) => f.path)).toContain("credits.txt");
    expect(guard.messages.length).toBeGreaterThan(0);
    expect(guard.secrets.state).toBe("passed");
    const [ctx] = w.stuck.scanned.filter((c) => c.landingId === null);
    expect(path.basename(ctx.clone)).toMatch(/^read-app-/);
    expect(existsSync(ctx.clone)).toBe(false);
  });

  it("runs a scheduled check in a clone of its own, one at a time, and removes the clone once it ends", async () => {
    const w = await heldWorld();
    expect(queueScheduledCheck(w.product, w.repo, "nightly")).toBe(true);
    await vi.waitFor(() => expect(w.stuck.scheduled).toHaveLength(1), { timeout: 20_000 });
    const [ctx] = w.stuck.scheduled;
    expect(ctx.landingId).toBeNull();
    expect(ctx.trigger).toBe("schedule");
    expect(path.basename(ctx.clone)).toMatch(/^read-app-/);
    expect(ctx.clone).not.toBe(w.landed.clone);
    // A second ask while the first runs is dropped.
    expect(queueScheduledCheck(w.product, w.repo, "nightly")).toBe(false);
    w.stuck.releaseNightly();
    await vi.waitFor(() => expect(existsSync(ctx.clone)).toBe(false), { timeout: 20_000 });
    await vi.waitFor(() => expect(queueScheduledCheck(w.product, w.repo, "nightly")).toBe(true), { timeout: 20_000 });
  });

  it("reads the git of record against main for the sweep's drift check", async () => {
    let record = "";
    const w = await heldWorld({}, async (w) => {
      await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
      record = path.join(path.dirname(w.work), `record-${w.product.slug}.git`);
      execFileSync("git", ["clone", "-q", "--bare", w.bare, record], { cwd: tmpdir() });
      viaApp(w, { record });
    });
    // Something other than afk writes the record's main while the landing is held.
    const elsewhere = path.join(path.dirname(w.work), `elsewhere-${w.product.slug}`);
    execFileSync("git", ["clone", "-q", record, elsewhere], { cwd: tmpdir() });
    commit(elsewhere, "z.txt", "z\n", "Z");
    git(elsewhere, "push", "-q", "origin", "HEAD:main");
    const drift = await within(driftOf((await storeProducts.getProduct(w.product.id))!, (await storeProducts.getProduct(w.product.id))!.repos[0]), 20_000, "the drift read");
    expect(drift).toMatchObject({ count: 1, catchUp: true });
  });

  it("stages the docs export into afk's remote, one staging at a time", async () => {
    const w = await heldWorld({ "docs/store/README.md": "<!-- Generated by scripts/export-docs.mjs. Do not edit. -->\nstale\n" }, async (w) => {
      await storeDocs.createDoc({ productId: w.product.id }, "0001 Use the store", "The store is canonical.", "adr");
    });
    const [a, b] = await within(Promise.all([syncDocsStore(w.product, w.repo), syncDocsStore(w.product, w.repo)]), 20_000, "the docs export's staging");
    const states = [a, b].map((x) => x.state).sort();
    expect(states).toEqual(["landing", "off"]);
    expect([a, b].find((x) => x.state === "off")).toMatchObject({ why: expect.stringMatching(/^an export is already (staging|landing)$/) });
    // Its branch is staged in afk's remote, queued behind the held landing.
    expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/afk-docs/")).not.toBe("");
    const docs = [a, b].find((x) => x.state === "landing") as { landing: { id: string } };
    expect((await storeLandings.getLanding(docs.landing.id))?.state).toBe("queued");
    const left = readdirSync(path.join(LANDER_ROOT, w.product.slug, ".trees")).filter((n) => n.startsWith("read-"));
    expect(left).toEqual([]);
  });
});
