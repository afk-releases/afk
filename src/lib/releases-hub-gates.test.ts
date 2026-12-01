import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubReleaseView } from "./domain/chrome-status";
import type { EvidenceItem } from "./domain/declared-tools";
import type { HelmTargetSpec } from "./domain/releases";
import { withRequestNote, type RequestNote } from "./request-note";

/**
 * A hub's Install now gates on Releases (AFK-6183): the prepared hub
 * delivery's chain step, whose unmet lines are what Install now refuses on,
 * shows on afk's hub move wherever the move's gates are drawn, each unmet
 * line overridden on that delivery, and met once a Production approver has.
 * The judgement stands in for `judgeChain`, reading the override rows as it
 * does; the rest is the store's.
 */
const hub = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-hub-gates-"));
  return {
    view: null as HubReleaseView | null,
    running: "",
    actor: null as unknown,
    product: null as unknown,
    /** The step's lines judged now: each unmet unless overridden or named in `metNow`. */
    gates: ["journeys-replayed"] as string[],
    metNow: new Set<string>(),
    /** A judgement that never ends, standing in for one still on its way. */
    stuck: false,
    /** A judgement that waits on this before it reads, and the request notes it read under. */
    hold: null as Promise<void> | null,
    heldNotes: [] as unknown[],
    nudges: 0,
    installs: [] as string[],
    /** The judgement's `still` throws, as a statement on a timeout does (AFK-9207). */
    stillFails: false,
    /** What `hubReleaseSummary` answers `/api/release`'s look with. */
    summary: null as unknown,
  };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
vi.mock("./release-train", async () => ({
  hubReleaseView: async () => hub.view,
  hubReleaseRow: async () => hub.view,
  installable: (p: NonNullable<HubReleaseView["prepared"]>) => p.state === "evaluated" || !p.stale,
  runningVersion: () => hub.running,
  // What Install now's press reads of the train (`hubPost`).
  preparedRelease: async () => hub.view?.prepared && { ...hub.view.prepared, by: null },
  releaseProduct: async () => hub.product,
  releaseTarget: (await import("./release-target")).releaseTarget,
  pressUnderWay: () => false,
  installRelease: async (deliveryId: string) => void hub.installs.push(deliveryId),
  prepareRelease: async () => undefined,
  hubReleaseSummary: async () => hub.summary,
}));
vi.mock("./actor", async (importOriginal) => ({ ...(await importOriginal<typeof import("./actor")>()), actorFrom: async () => hub.actor }));
vi.mock("./live", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./live")>()),
  nudge: () => {
    hub.nudges++;
  },
}));
vi.mock("./cells/coordinator", () => ({ cellsAtChart: async () => ({ cells: [], chart: null }) }));
vi.mock("./release-evidence", () => ({
  releaseEvidence: async () => null,
  releaseEvidenceReads: async () => "",
  // Install now's own evidence on a hub: the range, and no journey gates (`releaseEvidence` leaves them to the hub chain's step).
  keptReleaseEvidence: async () => ({
    value: { line: "1 commit since the hub's: 1 verified at its Do", range: { met: false, label: "range: no release Verify yet" }, reviewing: false, journeys: null, commits: [] },
    at: new Date().toISOString(),
    refreshing: false,
  }),
}));
vi.mock("./delivery/chain", async (importOriginal) => {
  const real = await importOriginal<typeof import("./delivery/chain")>();
  const { deliveryOverridesFor } = await import("./store/bound/chains");
  return {
    ...real,
    judgementReads: async (...args: Parameters<typeof real.judgementReads>) => {
      if (hub.stillFails) throw new Error("canceling statement due to statement timeout");
      return real.judgementReads(...args);
    },
    judgeChain: async (input: { product: { id: string }; target: { name: string }; version: string }) => {
      if (hub.stuck) return new Promise(() => {});
      if (hub.hold) {
        const { requestNote, behindNote } = await import("./request-note");
        hub.heldNotes.push(requestNote() ?? behindNote() ?? null);
        await hub.hold;
      }
      const overs = await deliveryOverridesFor(input.product.id, input.target.name, input.version);
      return {
        chain: { name: "hub" },
        checksFrom: input.version,
        ranges: [],
        evidence: [
          { key: "range", label: "range: a release Verify passed the range", met: true },
          ...hub.gates.map((key) => {
            const over = overs.find((o) => o.gate === key);
            const label = LABELS[key];
            if (over) return { key, label, met: true, overridable: true, override: { by: over.by?.name ?? "?", reason: over.reason, at: over.createdAt } };
            return { key, label, met: hub.metNow.has(key), overridable: true };
          }),
        ],
      };
    },
  };
});

const LABELS: Record<string, string> = {
  "journeys-replayed": "journeys replayed: 1 of 1 failed",
  "journeys-accepted": "journeys accepted: AFK-3530's recording at c8ac0f2 isn't accepted",
};

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")), ...(await import("./store/bound/chains")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { keptStepWaits, readMove, readReleases } = await import("./releases-read");
const { addGroupMapping } = await import("./store/bound/roles");
const { signInOnHub } = await import("./hub-sign-in");
const { POST: overrideGate } = await import("@/app/api/products/[id]/deliveries/[deliveryId]/override/route");
const { REASON_MAX, tooLongWords } = await import("@/lib/typed-bounds");
const { GET: releaseLook, POST: release } = await import("@/app/api/release/route");
const { KEPT_FAILED_MS, KEPT_MAX_MS } = await import("./releases-kept");
const { buildDeployments } = await import("./deployments-read");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

const world = {
  health: async () => null,
  onSale: async () => null,
  head: async () => null,
};
const ops = { opsPolicyFor: async () => null, getDoc: async () => null };

/** afk on a hub, with a release prepared: a hub delivery evaluated at afk-deploy's pin, whose journeys-replayed is unmet. */
async function aPreparedRelease(stored = [{ key: "journeys-replayed", label: "journeys replayed: 1 of 1 failed", met: false, overridable: true }]) {
  const p = await db.createProduct(`afk hub gates ${Math.random().toString(36).slice(2)}`);
  const repos: Record<string, string> = {};
  for (const name of ["afk", "afk-deploy"]) {
    const r = await db.createProductRepo(p.id, name);
    mkdirSync(r.localPath, { recursive: true });
    git(r.localPath, "init", "-q", "-b", "main");
    repos[name] = r.localPath;
  }
  const running = commit(repos.afk, "a.txt", "running");
  const built = commit(repos.afk, "a.txt", "built");
  const baseline = commit(repos["afk-deploy"], "afk.commit", `${running}\n`);
  const deploy = commit(repos["afk-deploy"], "afk.commit", `${built}\n`);
  const product = (await db.getProduct(p.id))!;
  for (const name of ["afk", "afk-deploy"]) await prepareBare(bareRepoPath(product.slug, name), repos[name]);
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "hub", spec);
  await db.putDeliveryChain(product.id, "hub", { artefact: "afk's release", steps: [{ target: "hub", gates: [{ gate: "range" }, { gate: "journeys-replayed" }] }] }, "afk-deploy", baseline);
  const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: deploy, changes: [], changeText: "", pins: {}, sessionId: null, job: null });
  await db.updateDelivery(d.id, { evidence: stored });
  hub.product = product;
  process.env.AFK_RELEASE_TARGET = `${product.slug}/hub`;
  hub.running = running;
  hub.view = {
    target: `${product.slug}/hub`,
    latest: null,
    built: { id: "b1", sha: built, createdAt: "2026-11-09T19:00:00.000Z", chart: null },
    building: null,
    prepared: { buildId: "b1", sha: built, deployCommit: deploy, deliveryId: d.id, state: "evaluated", changeText: "", judgement: null, output: null, stale: false },
    step: null,
    error: null,
  };
  return { product, deploy, delivery: d };
}

beforeAll(() => {
  process.env.AFK_HUB = "1";
  // A judgement these cases leave unsettled gives the board's one slot up at 250 ms rather than 5 s (AFK-10149).
  process.env.AFK_JUDGE_SLOT_MS = "250";
});
afterAll(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_JUDGE_SLOT_MS;
  delete process.env.AFK_RELEASE_TARGET;
});


// The override's waits a case shortened (AFK-9476) go back once it ends, however it ended.
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a hub's Install now gates on afk's hub move", () => {
  it("carries the prepared delivery's unmet journeys-replayed, overridable on that delivery, and met once overridden", async () => {
    const { product, deploy, delivery } = await aPreparedRelease();
    const move = async () => (await readReleases(product.id, { world, ops, keep: false }))!.groups[0].rows[0].moves[0];
    const before = await move();
    expect(before.deliveryId).toBe(delivery.id);
    // The hub names both its movers, and its press is a Production approver's, never a gate marked yours (AFK-5520).
    const group = (await readReleases(product.id, { world, ops, keep: false }))!.groups[0];
    expect(group.places.find((pl) => pl.key === "hub")?.line).toBe("moves on the ops manager's promotion once the gates are met, or a Production approver's Install now");
    expect(before.gates.find((g) => g.key === "install")).toMatchObject({ label: "a Production approver's Install now", mark: "not-yet", install: true });
    expect(before.gates.some((g) => g.mark === "you")).toBe(false);
    expect(before.gates.find((g) => g.key === "journeys-replayed")).toMatchObject({ mark: "not-yet", overridable: true });
    // One line per key: the chain step's range replaces Install now's.
    expect(before.gates.filter((g) => g.key === "range")).toEqual([expect.objectContaining({ mark: "met" })]);
    expect(await keptStepWaits(product, "hub", deploy)).toEqual([expect.objectContaining({ key: "journeys-replayed", met: false })]);

    // The move sheet keeps its Override, read from the delivery's record.
    const sheet = (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!;
    expect(sheet.gates.find((g) => g.key === "journeys-replayed")).toMatchObject({ overridable: true });

    // As the delivery's Override route records it.
    await db.recordDeliveryOverride({ productId: product.id, target: "hub", version: deploy, gate: "journeys-replayed", reason: "the slow first step", by: { id: "p1", name: "Avery" } });
    const after = await move();
    expect(after.gates.find((g) => g.key === "journeys-replayed")).toMatchObject({ mark: "met", label: expect.stringMatching(/overridden by Avery\)$/) });
    expect(after.gates.find((g) => g.key === "journeys-replayed")?.overridable).toBeUndefined();
  });

  it("no longer holds Install now on the gate once its Override is recorded on the delivery", async () => {
    const { product, deploy, delivery } = await aPreparedRelease();
    const iss = `https://idp-${Math.random()}.example`;
    process.env.AFK_OIDC_ISSUER = iss;
    const tag = Math.random().toString(36).slice(2);
    await addGroupMapping({ value: `prd-${tag}`, scope: { kind: "all" }, role: "production", by: null });
    hub.actor = await signInOnHub({ issuer: iss, subject: "lee", name: "Lee Hart", email: null, groups: [`prd-${tag}`], signedInAt: new Date().toISOString() });
    // Install now's 409 reads this, kept: the gate holds the press.
    expect(((await keptStepWaits(product, "hub", deploy)) as EvidenceItem[] | null)?.map((e) => e.key)).toEqual(["journeys-replayed"]);

    // A reason past the most afk keeps is refused in words, never cut, and overrides nothing (AFK-8984).
    const long = await overrideGate(new Request("http://hub.test/override", { method: "POST", body: JSON.stringify({ gate: "journeys-replayed", reason: "r".repeat(REASON_MAX + 1) }) }), {
      params: Promise.resolve({ id: product.id, deliveryId: delivery.id }),
    });
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe(tooLongWords(REASON_MAX + 1, REASON_MAX));
    expect(((await keptStepWaits(product, "hub", deploy)) as EvidenceItem[] | null)?.map((e) => e.key)).toEqual(["journeys-replayed"]);

    // The Override Settings › All, Releases and Deployments post, on the prepared delivery.
    const res = await overrideGate(new Request("http://hub.test/override", { method: "POST", body: JSON.stringify({ gate: "journeys-replayed", reason: "the slow first step" }) }), {
      params: Promise.resolve({ id: product.id, deliveryId: delivery.id }),
    });
    expect(res.status).toBe(200);
    // The route judges the target's gates again before it answers where that is quick, so the next press reads the gate met.
    expect(await keptStepWaits(product, "hub", deploy)).toEqual([]);
    hub.actor = null;
    delete process.env.AFK_OIDC_ISSUER;
  });

  /* AFK-4714, Verification standard 2.33 and 2.44: judging every kept gate of the target again can outlast the door's
     15 s, so the override answers by its deadline once written, and the gates are judged behind the reply, outside the request. */
  it("answers inside the door's cut while the target's gates are judged again without end, and Releases is nudged once they are", async () => {
    const { product, deploy, delivery } = await aPreparedRelease();
    await anApprover();
    expect(((await keptStepWaits(product, "hub", deploy)) as EvidenceItem[] | null)?.map((e) => e.key)).toEqual(["journeys-replayed"]);
    let release = () => {};
    hub.hold = new Promise((r) => (release = r));
    hub.heldNotes = [];
    hub.nudges = 0;
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    // The reply's deadline shortened from its 6 s, which override-waits.test.ts holds inside the door's cut (AFK-9476).
    vi.stubEnv("AFK_OVERRIDE_REPLY_MS", "500");
    const started = Date.now();
    const res = await withRequestNote(note, () => override(product, delivery.id, "journeys-replayed"));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.status).toBe(200);
    // Written before the reply: the override row, the delivery's record and the decision.
    expect(await db.deliveryOverridesFor(product.id, "hub", deploy)).toEqual([expect.objectContaining({ gate: "journeys-replayed" })]);
    expect((await db.getDelivery(delivery.id))?.evidence.find((e) => e.key === "journeys-replayed")).toMatchObject({ met: true, override: { by: "Lee Hart" } });
    // Still judging: nothing nudged yet, and the judgement reads none of the request's note.
    await vi.waitFor(() => expect(hub.heldNotes.length).toBeGreaterThan(0));
    expect(hub.heldNotes.every((n) => n === null)).toBe(true);
    expect(hub.nudges).toBe(0);
    hub.hold = null;
    release();
    await vi.waitFor(() => expect(hub.nudges).toBeGreaterThan(0));
    expect(await keptStepWaits(product, "hub", deploy)).toEqual([]);
    hub.actor = null;
    delete process.env.AFK_OIDC_ISSUER;
  }, 20_000);
});

/** A Production approver at All clients, signed in on the hub, as the presses' actor. */
async function anApprover() {
  const iss = `https://idp-${Math.random()}.example`;
  process.env.AFK_OIDC_ISSUER = iss;
  const tag = Math.random().toString(36).slice(2);
  await addGroupMapping({ value: `prd-${tag}`, scope: { kind: "all" }, role: "production", by: null });
  hub.actor = await signInOnHub({ issuer: iss, subject: "lee", name: "Lee Hart", email: null, groups: [`prd-${tag}`], signedInAt: new Date().toISOString() });
}

const override = (product: { id: string }, deliveryId: string, gate: string) =>
  overrideGate(new Request("http://hub.test/override", { method: "POST", body: JSON.stringify({ gate, reason: "the recording moved after the evaluation" }) }), {
    params: Promise.resolve({ id: product.id, deliveryId }),
  });
const installNow = (deliveryId: string) => release(new Request("http://hub.test/api/release", { method: "POST", body: JSON.stringify({ install: deliveryId }) }));

describe("a gate's Override judges the line as Install now does (AFK-7175)", () => {
  const accepted = { key: "journeys-accepted", label: "journeys accepted: AFK-3530 accepted by Lee Hart at c8ac0f2, unchanged since", met: true, overridable: true };
  beforeEach(async () => {
    hub.gates = ["journeys-accepted"];
    hub.metNow = new Set();
    hub.stuck = false;
    hub.installs = [];
    await anApprover();
  });
  afterEach(() => {
    hub.gates = ["journeys-replayed"];
    hub.metNow = new Set();
    hub.stuck = false;
    hub.actor = null;
    delete process.env.AFK_OIDC_ISSUER;
  });

  it("records the override of a line stored met at the evaluation and unmet judged now, and Install now goes on to the vote", async () => {
    const { product, deploy, delivery } = await aPreparedRelease([accepted]);
    const refused = await installNow(delivery.id);
    expect(refused.status).toBe(409);
    expect((await refused.json()).unmet).toEqual([LABELS["journeys-accepted"]]);

    const res = await override(product, delivery.id, "journeys-accepted");
    expect(res.status).toBe(200);
    expect(await db.deliveryOverridesFor(product.id, "hub", deploy)).toEqual([expect.objectContaining({ gate: "journeys-accepted", version: deploy })]);

    const pressed = await installNow(delivery.id);
    const body = await pressed.json();
    expect(pressed.status).toBe(202);
    expect(body.unmet).toBeUndefined();
    expect(body.ok).toBe(true);
  });

  it("refuses a line judged met now as met already, whatever the record stored, and records nothing", async () => {
    hub.metNow = new Set(["journeys-accepted"]);
    const { product, deploy, delivery } = await aPreparedRelease([{ ...accepted, met: false, label: LABELS["journeys-accepted"] }]);
    const res = await override(product, delivery.id, "journeys-accepted");
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(`${LABELS["journeys-accepted"]}: it is met already`);
    expect(await db.deliveryOverridesFor(product.id, "hub", deploy)).toEqual([]);
  });

  it("refuses in words while the step's reading is still on its way, well inside the door's 15 s, and records nothing", async () => {
    hub.stuck = true;
    const { product, deploy, delivery } = await aPreparedRelease([accepted]);
    // The judge's wait shortened from its 3 s, which override-waits.test.ts holds inside the door's cut (AFK-9476).
    vi.stubEnv("AFK_OVERRIDE_JUDGE_MS", "300");
    const started = Date.now();
    const res = await override(product, delivery.id, "journeys-accepted");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("journeys-accepted on hub is still being judged, so nothing was overridden. Press Override again in a moment");
    expect(await db.deliveryOverridesFor(product.id, "hub", deploy)).toEqual([]);
  }, 10_000);

  it("decides on the delivery's record where its target is in no chain", async () => {
    const { product } = await aPreparedRelease();
    const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh stg", context: "stg", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
    await db.putDeliveryTarget(product.id, "stg", spec);
    const version = "e".repeat(40);
    const soak = { key: "soak", label: "soaked 2h on integration (policy: 24h)", met: false, overridable: true };
    const unmet = await db.recordEvaluation({ productId: product.id, target: "stg", version, changes: [], changeText: "", pins: {}, sessionId: null, job: null, evidence: [soak] });
    expect((await override(product, unmet.id, "soak")).status).toBe(200);
    const met = await db.recordEvaluation({ productId: product.id, target: "stg", version: "f".repeat(40), changes: [], changeText: "", pins: {}, sessionId: null, job: null, evidence: [{ ...soak, met: true }] });
    expect((await override(product, met.id, "soak")).status).toBe(409);
  });
});

describe("the pages offer Override on a line judged unmet now that the delivery stored met (AFK-7251)", () => {
  const accepted = { key: "journeys-accepted", label: "journeys accepted: AFK-3530 accepted by Lee Hart at c8ac0f2, unchanged since", met: true, overridable: true };
  beforeEach(() => {
    hub.gates = ["journeys-accepted"];
    hub.metNow = new Set();
  });
  afterEach(() => {
    hub.gates = ["journeys-replayed"];
    hub.metNow = new Set();
  });

  /** A chain `stg` of one step onto target stg, whose evaluated delivery stored `stored`. */
  async function aChainStep(product: { id: string }, deploy: string, stored: (typeof accepted)[]) {
    const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh stg", context: "stg", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
    await db.putDeliveryTarget(product.id, "stg", spec);
    await db.putDeliveryChain(product.id, "stg", { artefact: "afk's staging", steps: [{ target: "stg", gates: [{ gate: "journeys-accepted" }] }] }, "afk-deploy", deploy);
    return db.recordEvaluation({ productId: product.id, target: "stg", version: deploy, changes: [], changeText: "", pins: {}, sessionId: null, job: null, evidence: stored });
  }
  const read = async (product: { id: string }) => (await readReleases(product.id, { world, ops, keep: false }))!;
  const chainRow = (payload: Awaited<ReturnType<typeof read>>) => payload.groups.flatMap((g) => g.rows).find((r) => r.key === "chain:stg")!;
  const deployments = async (product: Awaited<ReturnType<typeof aPreparedRelease>>["product"], payload: Awaited<ReturnType<typeof read>>) =>
    buildDeployments({
      product,
      releases: payload,
      targets: (await db.listAllDeliveryTargets()).filter((t) => t.productId === product.id),
      chains: (await db.listAllDeliveryChains()).filter((c) => c.productId === product.id),
      deliveries: [],
    });
  const stgPlace = (d: Awaited<ReturnType<typeof deployments>>) => [...d.unplaced, ...d.groups.flatMap((g) => [...g.outside, ...g.rungs.flatMap((r) => r.boxes.flatMap((b) => b.places))])].find((x) => x.target === "stg")!;

  it("on a chain step's move, its Deployments place and its sheet, each as the kept judgement reads the line", async () => {
    const { product, deploy } = await aPreparedRelease();
    const d = await aChainStep(product, deploy, [accepted]);
    const payload = await read(product);
    const move = chainRow(payload).moves[0];
    expect(move).toMatchObject({ version: deploy, deliveryId: d.id });
    expect(move.gates.find((g) => g.key === "journeys-accepted")).toMatchObject({ mark: "not-yet", overridable: true });
    expect(stgPlace(await deployments(product, payload)).next?.gates.find((g) => g.key === "journeys-accepted")).toMatchObject({ mark: "not-yet", overridable: true });

    const sheet = (await readMove(product.id, "chain:stg", 0, { world, ops, keep: false }))!;
    expect(sheet).toMatchObject({ deliveryId: d.id, recordedAt: null });
    expect(sheet.gates.find((g) => g.key === "journeys-accepted")).toMatchObject({ mark: "not-yet", overridable: true, reading: LABELS["journeys-accepted"] });
  });

  it("on afk's release row's sheet, at the prepared delivery's version, as its row and the route read it", async () => {
    const { product, deploy, delivery } = await aPreparedRelease([accepted]);
    expect(delivery.version).toBe(deploy);
    const row = (await read(product)).groups[0].rows[0];
    expect(row.moves[0].gates.find((g) => g.key === "journeys-accepted")).toMatchObject({ mark: "not-yet", overridable: true });
    const sheet = (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!;
    expect(sheet).toMatchObject({ deliveryId: delivery.id, recordedAt: null });
    expect(sheet.gates.find((g) => g.key === "journeys-accepted")).toMatchObject({ mark: "not-yet", overridable: true });
  });

  it("offers none on a line judged met now that the delivery stored unmet", async () => {
    hub.metNow = new Set(["journeys-accepted"]);
    const { product, deploy } = await aPreparedRelease([{ ...accepted, met: false }]);
    await aChainStep(product, deploy, [{ ...accepted, met: false }]);
    const payload = await read(product);
    const lines = [
      chainRow(payload).moves[0].gates,
      payload.groups[0].rows[0].moves[0].gates,
      stgPlace(await deployments(product, payload)).next!.gates,
      (await readMove(product.id, "chain:stg", 0, { world, ops, keep: false }))!.gates,
      (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!.gates,
    ].map((gates) => gates.find((g) => g.key === "journeys-accepted"));
    for (const g of lines) expect(g).toMatchObject({ mark: "met" });
    expect(lines.every((g) => !g?.overridable)).toBe(true);
  });

  it("offers none where no evaluated or refused delivery of the version takes it", async () => {
    const { product, deploy } = await aPreparedRelease();
    const d = await aChainStep(product, deploy, [accepted]);
    await db.updateDelivery(d.id, { state: "running" });
    const gate = chainRow(await read(product)).moves[0].gates.find((g) => g.key === "journeys-accepted");
    expect(gate).toMatchObject({ mark: "not-yet" });
    expect(gate?.overridable).toBeUndefined();
  });
});

/* AFK-9207: where the step's judgement can't be read, and no good reading answers for it, the move onto the hub on afk's
   release row and Install now's pop-out say so with when afk reads it again, never that it is still on its way. */
describe("the hub's step whose judgement keeps failing to read (AFK-9207)", () => {
  afterEach(() => {
    hub.stillFails = false;
    hub.summary = null;
    vi.useRealTimers();
  });

  /** afk's move onto the hub, and Install now's look, with the step's judgement failing. */
  async function unread(now: number, product: { id: string }) {
    const move = (await readReleases(product.id, { world, ops, keep: true, waitMs: 10_000 }))!.groups[0].rows[0].moves[0];
    const retryAt = Date.parse(move.gatesUnread?.retryAt ?? "");
    expect(retryAt - now).toBeGreaterThan(KEPT_FAILED_MS - 5_000);
    expect(retryAt - now).toBeLessThanOrEqual(KEPT_FAILED_MS + 5_000);
    // The step's gates aren't drawn as still on their way: Install now's own evidence is fresh, so nothing is refreshing.
    expect(move.refreshing).toBeUndefined();
    expect(move.gates.find((g) => g.key === "journeys-replayed")).toBeUndefined();
    hub.summary = { commits: [], hub: { prepared: hub.view!.prepared } };
    const look = await (await releaseLook()).json();
    expect(look.waits).toBeNull();
    expect(look.gatesUnread).toEqual({ retryAt: expect.any(String) });
    expect(Date.parse(look.gatesUnread.retryAt) - now).toBeGreaterThan(KEPT_FAILED_MS - 5_000);
  }

  it("says so at the step's first read", async () => {
    const { product } = await aPreparedRelease();
    hub.stillFails = true;
    await unread(Date.now(), product);
  });

  it("says so past twice its ttl after a good reading", async () => {
    const { product } = await aPreparedRelease();
    const good = (await readReleases(product.id, { world, ops, keep: true, waitMs: 10_000 }))!.groups[0].rows[0].moves[0];
    expect(good.gatesUnread).toBeUndefined();
    expect(good.gates.find((g) => g.key === "journeys-replayed")).toBeTruthy();
    hub.stillFails = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = Date.now() + 2 * KEPT_MAX_MS + 60_000;
    vi.setSystemTime(later);
    await unread(later, product);
  });
});
