import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LEFT_TO_RANGE } from "./domain/chrome-status";
import { type DocMeta } from "./domain/documents";
import { type TerraformTargetSpec, type VerifiedHow } from "./domain/releases";

/**
 * Releases' read model (AFK-1659): its three sources of rows — a product's
 * chains (and targets in none), its targets alone, and neither — each cell's
 * version, and a delivery waiting on a stored card, which wears peach and
 * names the card's Inbox item.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/chains")), ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/ops")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { confirmDelivery, evaluateDelivery } = await import("./delivery/deliver");
const { AFK_PROMOTION } = await import("./delivery/gate");
const { HELD } = await import("./afk-jobs");
const { resetTfcStub } = await import("./delivery/tfc-stub");
const { readReleases, releasesSeenBy } = await import("./releases-read");
const { evidenceGates } = await import("./releases-gates");
const { EVERYTHING } = await import("./sight");
const { forgetKept } = await import("./releases-kept");
const { verifiedSummary } = await import("./delivery/chain");
const { buildDeployments } = await import("./deployments-read");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string, message: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

function policy(lines: string[], accepted = true) {
  return {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: accepted ? "2026-10-12T00:00:00.000Z" : null }) as unknown as DocMeta,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${lines.join("\n")}\n\`\`\`\n` }),
  };
}

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const DO = { sessionId: "sess-do", job: "do" };

/** Stands in for what the read reaches outside the store: health URLs, App Store Connect, checkouts. */
function world(over: { health?: Record<string, string> } = {}) {
  return {
    health: async (url: string) => over.health?.[url] ?? null,
    onSale: async () => null,
    head: async (cwd: string) => {
      try {
        return git(cwd, "rev-parse", "HEAD");
      } catch {
        return null;
      }
    },
  };
}

/** A product with one repo `infra` on main, and two Terraform targets on the stub. */
async function aProduct() {
  const p = await db.createProduct(`releases ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const baseline = commit(repo.localPath, "aws/main.tf", TF("first"), "The first bucket");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const name of ["stg", "prd"]) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  const land = (text: string, message: string) => {
    const sha = commit(repo.localPath, "aws/main.tf", text, message);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return sha;
  };
  return { product, repo, baseline, land };
}

beforeEach(() => {
  resetTfcStub();
  forgetKept();
});

describe("Releases' rows", () => {
  it("name afk as the mover on a step whose line names afk, before any other job there (AFK-9440)", async () => {
    const { product, baseline } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by afk, ops_manager", "deliver: prd by afk"]);
    const [g] = (await readReleases(product.id, { world: world(), ops }))!.groups;
    expect(g.places.map((x) => x.line)).toEqual(["infra's main", "moves when afk or the ops manager delivers", "moves when afk delivers"]);
  });

  it("are one per chain, named by its artefact, with each step's version and a card-held delivery in peach", async () => {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by do", "deliver: prd by do, ask"]);
    const v = land(TF("second"), "A second bucket");
    const d = await evaluateDelivery(product, "stg", v, DO, ops);
    expect((await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: ops })).state).toBe("delivered");
    // prd is the user's: its delivery is evaluated, and its card stored in the Inbox.
    const p = await evaluateDelivery(product, "prd", v, DO, ops);
    // Before its card is stored, the gate says the approval is still to be asked for (AFK-9436).
    const [early] = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows;
    expect(early.moves[1].gates.find((x) => x.key === "card")).toEqual({ key: "card", label: "your approval, once it is asked for", mark: "not-yet", approval: "asked" });
    forgetKept();
    const todo = await db.createTodo(product.id, "Carry the bucket to prd", { creator: "human" });
    await db.deferQuestion({
      productId: product.id,
      todoId: todo.id,
      sessionId: DO.sessionId,
      question: `Deliver ${v.slice(0, 7)} to prd`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: product.name, target: "prd", version: v, changeSet: p.changeText, what: "to prd" } },
    });

    const r = (await readReleases(product.id, { world: world(), ops }))!;
    expect(r.source).toBe("chains");
    expect(r.groups).toHaveLength(1);
    const [g] = r.groups;
    expect(g.heading).toBe("infrastructure");
    expect(g.places.map((x) => x.label)).toEqual(["Workshop", "stg", "prd"]);
    expect(g.places[0].line).toBe("infra's main");
    expect(g.places[2]).toMatchObject({ line: "moves on your approval", onApproval: true });
    const [row] = g.rows;
    expect(row.name).toBe("infrastructure");
    // The workshop is main; stg runs what was delivered there; prd has had nothing.
    expect(row.cells.map((c) => c.version)).toEqual([v, v, null]);
    expect(row.cells[2].empty).toBe("Not here yet");
    expect(row.moves[0]).toMatchObject({ version: null, quiet: "nothing new" });
    expect(row.moves[1]).toMatchObject({ version: v, deliveryId: p.id });
    const gates = row.moves[1].gates;
    // The delivery records the soak unmet and overridable, so its line offers Override (AFK-1661).
    expect(gates.find((x) => x.key === "soak")).toMatchObject({ mark: "under-way", overridable: true });
    expect(gates.find((x) => x.key === "card")).toEqual({ key: "card", label: "your approval", mark: "you", card: `questions:${todo.id}`, approval: "stored" });
    expect(row).toMatchObject({ waitsOnYou: true, onTheWay: true });
    // Read by someone who isn't one of prd's Production approvers, the step and the gate are the group's (AFK-14586).
    const seen = releasesSeenBy(r, EVERYTHING, { id: "p-viewer", signOut: "/oauth2/logout", approves: false }).groups[0];
    const theirs = { key: "card", label: "the Production approvers' approval", mark: "under-way", card: `questions:${todo.id}`, approval: "stored" };
    expect(seen).toMatchObject({ places: [{}, {}, { line: "moves on the Production approvers' approval" }], rows: [{ waitsOnYou: false, onTheWay: true, moves: [{}, { gates: expect.arrayContaining([theirs]) }] }] });
    expect(releasesSeenBy(r, EVERYTHING, { id: "p-sam", signOut: "/oauth2/logout", approves: true })).toEqual(r);
  });

  it("name afk's promotion held for a person as waiting for the ops manager to ask, then on your approval once it is stored (AFK-9690)", async () => {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by do", "deliver: prd by afk, ops_manager"]);
    const v = land(TF("second"), "A second bucket");
    const d = await evaluateDelivery(product, "stg", v, DO, ops);
    await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: ops });
    const p = await evaluateDelivery(product, "prd", v, AFK_PROMOTION, ops);
    // As afk's promotion holds it (`settle` in delivery/promote.ts): evaluated, its judgement starting HELD.
    await db.updateDelivery(p.id, { what: "afk's promotion: prd", judgement: `${HELD}: prd would delete aws_s3_bucket.logs, which holds data. The ops manager confirms it` });
    forgetKept();
    const [held] = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows;
    expect(held.moves[1]).toMatchObject({ version: v, deliveryId: p.id });
    // It leads the soak still counting, so the place line names it.
    expect(held.moves[1].gates[0]).toEqual({ key: "card", label: "the ops manager asks for approval", mark: "under-way" });
    expect(held.moves[1].gates.find((x) => x.key === "soak")).toMatchObject({ mark: "under-way" });

    // The ops manager's confirming call stores the Delivery: the gate is the reader's.
    const todo = await db.createTodo(product.id, "Carry the bucket to prd", { creator: "human" });
    await db.deferQuestion({
      productId: product.id,
      todoId: todo.id,
      sessionId: "sess-ops",
      question: `Deliver ${v.slice(0, 7)} to prd`,
      options: [{ label: "Accept" }, { label: "Decline" }],
      card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: product.name, target: "prd", version: v, changeSet: p.changeText, what: "to prd" } },
    });
    forgetKept();
    const [stored] = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows;
    expect(stored.moves[1].gates.find((x) => x.key === "card")).toEqual({ key: "card", label: "your approval", mark: "you", card: `questions:${todo.id}`, approval: "stored" });
  });

  it("show the gates of a version nobody asked to deliver, without counting it on its way (AFK-1803)", async () => {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [{ gate: "soak" }] }] }, "infra", baseline);
    const ops = policy(["soak: 24h", "deliver: stg by do"]);
    const d = await evaluateDelivery(product, "stg", baseline, DO, ops);
    await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: ops });
    const v = land(TF("second"), "A second bucket");

    // Main moved past stg, and nobody has asked for it: its gates show, but it isn't on its way.
    const [unasked] = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows;
    expect(unasked.moves[0]).toMatchObject({ version: v, deliveryId: null, unasked: true });
    expect(unasked.moves[0].gates.length).toBeGreaterThan(0);
    expect(unasked.onTheWay).toBe(false);

    // Once a delivery of it is asked for, it is.
    const asked = await evaluateDelivery(product, "stg", v, DO, ops);
    forgetKept();
    const [row] = (await readReleases(product.id, { world: world(), ops }))!.groups[0].rows;
    expect(row.moves[0]).toMatchObject({ version: v, deliveryId: asked.id });
    expect(row.moves[0].unasked).toBeUndefined();
    expect(row.onTheWay).toBe(true);
  });

  it("are one per target where a product has targets and no chain", async () => {
    const { product, baseline, land } = await aProduct();
    const ops = policy(["deliver: stg by do", "deliver: prd by do"]);
    const d = await evaluateDelivery(product, "prd", baseline, DO, ops);
    await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to prd" }, DO, undefined, { world: ops });
    const v = land(TF("second"), "A second bucket");

    const r = (await readReleases(product.id, { world: world(), ops }))!;
    expect(r.source).toBe("targets");
    // Two one-step rows from one repo share a heading and "Target".
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].places.map((x) => x.label)).toEqual(["Workshop", "Target"]);
    const rows = r.groups[0].rows;
    expect(rows.map((x) => x.name)).toEqual(["prd", "stg"]);
    expect(rows[0].cells.map((c) => c.version)).toEqual([v, baseline]);
    // Main moved past prd, a step that names no gate: nobody has asked for it.
    expect(rows[0].moves[0]).toMatchObject({ version: null, quiet: "not asked for" });
    expect(rows[1].cells[1]).toMatchObject({ version: null, empty: "Not here yet" });
  });

  it("mark the cell of a place the accepted policy serves people from, never its shared column, and only once accepted (AFK-2876)", async () => {
    const { product } = await aProduct();
    const lines = ["deliver: stg by do", "deliver: prd by do", "serves: prd"];
    const r = (await readReleases(product.id, { world: world(), ops: policy(lines) }))!;
    expect(r.serves).toEqual(["prd"]);
    expect(r.groups[0].places.map((x) => x.key)).toEqual(["workshop", "step:0"]);
    // Two one-step rows share "Target": only prd's row marks its target's cell.
    expect(r.groups[0].rows.map((row) => [row.name, row.cells.map((c) => !!c.serves)])).toEqual([
      ["prd", [false, true]],
      ["stg", [false, false]],
    ]);
    // A draft the user hasn't accepted says nothing yet.
    const draft = (await readReleases(product.id, { world: world(), ops: policy(lines, false) }))!;
    expect(draft.serves).toEqual([]);
    expect(draft.groups[0].rows.flatMap((row) => row.cells).some((c) => c.serves)).toBe(false);
  });

  it("mark prd's cell on a product with neither chain nor target, by its place's key (AFK-2876)", async () => {
    const p = await db.createProduct(`plain ${Math.random().toString(36).slice(2)}`);
    const ops = policy(["stg_health: https://stg.example.test/health", "prod_health: https://prd.example.test/health", "serves: prd"]);
    const r = (await readReleases(p.id, { world: world(), ops }))!;
    const [g] = r.groups;
    expect(g.places.map((x) => x.key)).toEqual(["stg", "prd"]);
    expect(g.rows[0].cells.map((c) => !!c.serves)).toEqual([false, true]);
  });

  it("keep the health URLs no target reports beside the targets, as a group of their own, prd marked serving (AFK-9258)", async () => {
    const p = await db.createProduct(`webhook ${Math.random().toString(36).slice(2)}`);
    const repo = await db.createProductRepo(p.id, "infra");
    mkdirSync(repo.localPath, { recursive: true });
    git(repo.localPath, "init", "-q", "-b", "main");
    commit(repo.localPath, "aws/main.tf", TF("first"), "The first bucket");
    const product = (await db.getProduct(p.id))!;
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `webhook-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, "webhook", spec);
    // No deliver line, so the schedule keeps `serves: prd` (`servesRefusal`, AFK-9224).
    const lines = ["stg_health: https://stg.example.test/health", "prod_health: https://prd.example.test/health", "serves: prd"];
    const w = world({ health: { "https://stg.example.test/health": "2222222bbbb", "https://prd.example.test/health": "3333333cccc" } });
    const r = (await readReleases(product.id, { world: w, ops: policy(lines) }))!;
    expect(r.source).toBe("targets");
    expect(r.groups.map((g) => [g.key, g.places.map((x) => x.key)])).toEqual([
      ["infra|1", ["workshop", "webhook"]],
      ["health", ["stg", "prd"]],
    ]);
    const health = r.groups[1];
    expect(health.heading).toBe(product.name);
    expect(health.places.map((x) => x.health)).toEqual(["healthy", "healthy"]);
    const [row] = health.rows;
    expect(row.cells.map((c) => [c.version, !!c.serves])).toEqual([["2222222bbbb", false], ["3333333cccc", true]]);
    // stg's commit moves to prd by the release train, as on a product with neither.
    expect(row.moves[0].version).toBe("2222222bbbb");

    // A target named stg, or one whose own health is prod_health's URL, already reports its place.
    await db.putDeliveryTarget(product.id, "stg", { ...spec, workspace: `stg-${product.slug}` });
    await db.putDeliveryTarget(product.id, "live", { ...spec, workspace: `live-${product.slug}`, health: "https://prd.example.test/health" });
    forgetKept();
    const both = (await readReleases(product.id, { world: w, ops: policy(lines) }))!;
    expect(both.groups.some((g) => g.key === "health")).toBe(false);
  });

  it("give the repo declaring the environments a group of its own where no target moves from it (AFK-1725)", async () => {
    const { product } = await aProduct();
    const app = await db.createProductRepo(product.id, "app");
    mkdirSync(path.join(app.localPath, ".afk"), { recursive: true });
    git(app.localPath, "init", "-q", "-b", "main");
    writeFileSync(path.join(app.localPath, ".afk/environment.yaml"), "manifests: deploy/\n");
    const head = commit(app.localPath, "README", "app\n", "The app");
    const ops = policy(["deliver: stg by do", "deliver: prd by do"]);
    const r = (await readReleases(product.id, { world: world(), ops }))!;
    expect(r.source).toBe("targets");
    expect(r.groups.map((g) => g.heading)).toEqual(["app", "prd and stg"]);
    const [env, infra] = r.groups;
    expect(env.places).toHaveLength(1);
    expect(env.places[0]).toMatchObject({ key: "workshop", line: "app's main", health: null, url: null });
    expect(env.rows[0].cells[0].version).toBe(head);
    // The targets' rows keep their own repo's main, which is what they move from.
    expect(infra.places[0]).toMatchObject({ line: "infra's main" });
  });

  it("on a hub, keep a chain's steps before the hub's own target, so stg-hub reads as any chained place on Deployments (AFK-7000)", async () => {
    const { product, baseline, land } = await aProduct();
    const spec = (await db.listDeliveryTargets(product.id)).find((t) => t.name === "stg")!.spec;
    await db.putDeliveryTarget(product.id, "rehearsal", { ...spec, workspace: `rehearsal-${product.slug}` } as TerraformTargetSpec);
    await db.putDeliveryChain(product.id, "hub", { artefact: "hub", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", baseline);
    await db.putDeliveryChain(product.id, "rehearsal", { artefact: "rehearsal", steps: [{ target: "rehearsal", gates: [] }] }, "infra", baseline);
    const ops = policy(["deliver: stg by ops_manager", "deliver: prd by ops_manager", "deliver: rehearsal by ops_manager"]);
    const OPS = { sessionId: "sess-ops", job: "ops_manager" };
    const d = await evaluateDelivery(product, "stg", baseline, OPS, ops);
    await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, OPS, undefined, { world: ops });
    const v = land(TF("second"), "A second bucket");
    const next = await evaluateDelivery(product, "stg", v, OPS, ops);

    const was = { hub: process.env.AFK_HUB, target: process.env.AFK_RELEASE_TARGET };
    process.env.AFK_HUB = "1";
    process.env.AFK_RELEASE_TARGET = `${product.slug}/prd`;
    try {
      // afk's release group shows the hub's own place; read here without it.
      const r = (await readReleases(product.id, { world: world(), ops, release: false }))!;
      // The hub chain keeps its stg step, a one-step row beside the rehearsal's under "Target"; prd is in no row.
      expect(r.groups).toHaveLength(1);
      const [g] = r.groups;
      expect(g.places.map((x) => x.key)).toEqual(["workshop", "step:0"]);
      expect(g.rows.map((row) => [row.chain, row.places.map((x) => x.target)])).toEqual([
        ["hub", [null, "stg"]],
        ["rehearsal", [null, "rehearsal"]],
      ]);
      const [hub] = g.rows;
      expect(hub.cells[1].version).toBe(baseline);
      expect(hub.moves[0]).toMatchObject({ version: v, deliveryId: next.id });

      const place = (rung: "staging" | "production", installation: string) => ({ installation, rung, group: "afk" });
      const targets = (await db.listDeliveryTargets(product.id)).map((t) => ({
        ...t,
        spec: { ...t.spec, place: t.name === "stg" ? place("staging", "Staging") : t.name === "prd" ? place("production", "Hub") : { installation: "Rehearsal", rung: null, group: "afk" } },
      }));
      const page = buildDeployments({ product, releases: r, targets, chains: await db.listDeliveryChains(product.id), deliveries: [] });
      const stg = page.groups[0].rungs.find((x) => x.rung === "staging")!.boxes[0].places[0];
      expect(stg).toMatchObject({ name: "stg", version: baseline, tone: "moving", line: expect.stringMatching(new RegExp(`^${v.slice(0, 7)} on its way`)) });
      expect(page.groups[0].counts).toMatch(/^1 on its way/);
    } finally {
      for (const [k, x] of [["AFK_HUB", was.hub], ["AFK_RELEASE_TARGET", was.target]] as const) {
        if (x === undefined) delete process.env[k];
        else process.env[k] = x;
      }
    }
  });

  it("are one named for a product with neither: the health URLs its Ops schedule names", async () => {
    const p = await db.createProduct(`plain ${Math.random().toString(36).slice(2)}`);
    const ops = policy(["soak: 24h", "stg_health: https://stg.example.test/health", "prod_health: https://prd.example.test/health"]);
    const w = world({ health: { "https://stg.example.test/health": "2222222bbbb", "https://prd.example.test/health": "3333333cccc" } });
    const r = (await readReleases(p.id, { world: w, ops }))!;
    expect(r.source).toBe("product");
    expect(r.groups).toHaveLength(1);
    const [g] = r.groups;
    expect(g.heading).toBe(p.name);
    expect(g.places.map((x) => [x.label, x.health])).toEqual([["stg", "healthy"], ["prd", "healthy"]]);
    const [row] = g.rows;
    expect(row.cells.map((c) => c.version)).toEqual(["2222222bbbb", "3333333cccc"]);
    // Toward prd, what afk knows without a chain: stg's commit and its soak, from when the train first saw it there (AFK-1868).
    expect(row.moves[0].version).toBe("2222222bbbb");
    expect(row.moves[0].gates.map((x) => [x.key, x.mark])).toEqual([["soak", "not-yet"]]);
    await db.noteStgCommit(p.id, "2222222bbbb", new Date(Date.now() - 2 * 3_600_000).toISOString());
    const seen = (await readReleases(p.id, { world: w, ops }))!.groups[0].rows[0].moves[0];
    expect(seen.gates).toEqual([expect.objectContaining({ key: "soak", label: "soak: 2h of 24h", mark: "under-way" })]);
  });
});

describe("Releases' kept readings (AFK-1672)", () => {
  /** A product whose prd step names verified and range, with main delivered to stg: its move to prd is judged live. */
  async function judgedLive() {
    const { product, baseline, land } = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "verified" }, { gate: "range" }] }] }, "infra", baseline);
    await db.setProductRole(product.id, "tech_lead", true);
    const ops = policy(["deliver: stg by do", "deliver: prd by do"]);
    const v = land(TF("second"), "A second bucket");
    const d = await evaluateDelivery(product, "stg", v, DO, ops);
    expect((await confirmDelivery(product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: ops })).state).toBe("delivered");
    const read = async (keep: boolean) => (await readReleases(product.id, { world: world(), ops, keep, waitMs: 10_000 }))!.groups[0].rows[0].moves[1];
    return { product: (await db.getProduct(product.id))!, baseline, v, read };
  }
  const verdict = (productId: string, sha: string) => db.recordVerdict({ productId, repo: "infra", sha, role: "tech_lead", verdict: "pass", note: "fine", sessionId: null });

  it("read the gates exactly as judgeChain does, before and after a role's past verdict in the range", async () => {
    const { product, v, read } = await judgedLive();
    const kept = await read(true);
    expect(kept.version).toBe(v);
    expect(kept.refreshing).toBeUndefined();
    expect(kept.gates).toEqual((await read(false)).gates);
    expect(kept.gates.find((g) => g.key === "verified")).toMatchObject({ label: "verified: 1 left for the range review", mark: "met" });
    await verdict(product.id, v);
    const after = await read(true);
    expect(after.gates).toEqual((await read(false)).gates);
    expect(after.gates.find((g) => g.key === "verified")).toMatchObject({ label: "verified: 1 by the roles", mark: "met" });
  });

  it("keep a judgement through a verdict outside its range, and drop it for one inside", async () => {
    const { product, baseline, v } = await judgedLive();
    const { judgeChain, judgementReads } = await import("./delivery/chain");
    const [target] = (await db.listDeliveryTargets(product.id)).filter((t) => t.name === "prd");
    const input = { product, target, version: v, prior: null, schedule: null, git: bareRepoPath(product.slug, "infra") };
    const j = (await judgeChain(input))!;
    expect(j.ranges).toEqual([{ repo: "infra", shas: [v], judged: [v] }]);
    const before = await judgementReads(input, j);
    // The baseline is where the range starts, outside it.
    await verdict(product.id, baseline);
    expect(await judgementReads(input, j)).toBe(before);
    await verdict(product.id, v);
    expect(await judgementReads(input, j)).not.toBe(before);
  });

  it("paint a place whose health URL doesn't answer without waiting on it", async () => {
    const p = await db.createProduct(`slow ${Math.random().toString(36).slice(2)}`);
    const ops = policy(["stg_health: https://stg.example.test/health", "prod_health: https://prd.unreachable.test/health"]);
    const w = { ...world(), health: (url: string) => (url.includes("unreachable") ? new Promise<string | null>(() => {}) : Promise.resolve("2222222bbbb")) };
    const started = Date.now();
    const r = (await readReleases(p.id, { world: w, ops, keep: true, waitMs: 50 }))!;
    expect(Date.now() - started).toBeLessThan(2_000);
    const [row] = r.groups[0].rows;
    expect(row.cells.map((c) => c.version ?? c.empty)).toEqual(["2222222bbbb", "reading the health check"]);
    expect(r.groups[0].places.map((x) => x.health)).toEqual(["healthy", null]);
  });
});

describe("a step's evidence as gates", () => {
  it("marks an unmet overridable gate overridable, and nothing met or never overridden (AFK-1661)", () => {
    const gates = evidenceGates([
      { key: "soak", label: "soaked 3h of the policy's 24h: 21h to go", met: false, overridable: true },
      { key: "window", label: "outside every promotion window", met: false, overridable: false },
      { key: "verified", label: "2 commits since abc1234: 2 verified at their Do", met: true, overridable: true },
    ]);
    expect(gates.map((g) => [g.key, !!g.overridable])).toEqual([["soak", true], ["window", false], ["verified", false]]);
  });

  it("leaves out what is the path itself, and counts down, reviews and refuses", () => {
    const e = (key: string, label: string, met: boolean) => ({ key, label, met, overridable: key !== "step" });
    expect(
      evidenceGates([
        e("step", "passed stg", true),
        e("soak", "soaked 3h of the policy's 24h: 21h to go", false),
        e("range", "range review: a release Verify is reading 4 commits since abc1234, starting", false),
        e("window", "outside every promotion window", false),
        e("checks", "checks run from abc1234", true),
      ]).map((g) => [g.key, g.mark]),
    ).toEqual([["soak", "under-way"], ["range", "under-way"], ["window", "not-yet"]]);
    expect(evidenceGates([e("range", "range review: a release Verify failed 4 commits since abc1234 with 1 finding", false)])[0].mark).toBe("not-yet");
  });
});

describe("a gate's short label", () => {
  it("keeps a moment's whole UTC token, for the screen to redraw, and reads a line stored before it in its own form (AFK-12231)", () => {
    const g = (key: string, label: string) => evidenceGates([{ key, label, met: false, overridable: true }])[0].label;
    const lost = (when: string) => `journeys replayed: AFK-1's replay on stg was lost, and runs again at ${when}: it failed on stg's pull`;
    const rows: [string, string, string][] = [
      ["journeys-replayed", lost("2026-11-30 13:00 UTC"), "journeys replayed: lost once, runs again at 2026-11-30 13:00 UTC"],
      ["journeys-replayed", lost("13:00 UTC"), "journeys replayed: lost once, runs again at 13:00 UTC"],
      ["window", "outside every promotion window: the next opens 2026-11-30 08:00 UTC", "window: opens 2026-11-30 08:00 UTC"],
      ["window", "outside every promotion window: the next opens 2026-11-30T08:00:00.000Z", "window: opens 2026-11-30 08:00 UTC"],
    ];
    expect(rows.map(([key, line]) => g(key, line))).toEqual(rows.map(([, , short]) => short));
  });

  it("says a candidate was soaked again in every short label of a crossed soak, as todo 1's rows of AFK-12235's plan word them", () => {
    const g = (key: string, label: string, met: boolean) => evidenceGates([{ key, label, met, overridable: true }])[0];
    const rows: [string, string, boolean, string, string][] = [
      ["soak", "soaked again on stg-hub 40m of its floor 2h, from 2026-11-29 13:00 UTC, after a spell crossed its targets: 1h 20m to go", false, "soak again: 40m of 2h on stg-hub", "under-way"],
      ["soak", "soaked again on stg-hub 2h of its floor 2h, from 2026-11-29 13:00 UTC, after a spell crossed its targets", true, "soak again: 2h of 2h on stg-hub", "met"],
      ["soak:targets", "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%; afk soaks it again once the hour of the spell has ended and no probe fails", false, "targets: crossed, soaked again next", "not-yet"],
      ["soak:targets", "targets: stg-hub has no readings past its warm-up since afk soaked it again from 2026-11-29 13:00 UTC yet", false, "targets: soaked again, no reading yet", "not-yet"],
      ["soak:targets", "targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% since afk soaked it again from 2026-11-29 13:00 UTC: 1 route read", true, "targets: within since soaked again", "met"],
      ["soak:targets", "targets: stg-hub crossed the register's targets again after afk soaked it again from 2026-11-29 13:00 UTC: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%", false, "targets: crossed again, staging free", "not-yet"],
      ["soak:targets", "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%", false, "targets: crossed in the soak", "not-yet"],
      ["soak:probes", "probes: 1 of 1 on stg-hub not read since afk soaked it again from 2026-11-29 13:00 UTC", false, "probes: not read since soaked again", "not-yet"],
    ];
    expect(rows.map(([key, label, met]) => [g(key, label, met).label, g(key, label, met).mark])).toEqual(rows.map(([, , , short, mark]) => [short, mark]));
    // A soak not soaked again keeps its words.
    expect(g("soak:probes", "probes: 1 of 1 on stg-hub not read since it arrived", false).label).toBe("probes: 1 of 1 not read since it arrived");
    expect(g("soak:targets", "targets: stg-hub has no readings past its warm-up in the soak yet", false).label).toBe("targets: no reading yet");
  });

  it("says what a maintenance window set aside, as todo 2's rows of AFK-12234's plan word them, and keeps todo 1's labels where hours were set aside (AFK-12236)", () => {
    const g = (key: string, label: string, met: boolean) => evidenceGates([{ key, label, met, overridable: true }])[0];
    const rows: [string, string, boolean, string, string][] = [
      ["soak", "soaked 1h 30m on stg-hub of its floor 2h, not counting 4h in its maintenance window: 30m to go", false, "soak: 1h 30m of 2h on stg-hub, 4h window aside", "under-way"],
      ["soak", "soaked 2h on stg-hub of its floor 2h, not counting 4h in its maintenance window", true, "soak: 2h of 2h on stg-hub, 4h window aside", "met"],
      ["soak:targets", "targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% in the soak: 1 route read, 4h set aside for its maintenance window", true, "targets: within over the soak, 4h set aside", "met"],
      ["soak:targets", "targets: stg-hub has no readings past its warm-up outside its maintenance window in the soak yet", false, "targets: no reading yet", "not-yet"],
      ["soak:targets", "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%, 4h set aside for its maintenance window", false, "targets: crossed in the soak", "not-yet"],
      // Todo 1's states keep their short labels where hours were set aside.
      ["soak", "soaked again on stg-hub 40m of its floor 2h, from 2026-11-29 13:00 UTC, after a spell crossed its targets, not counting 4h in its maintenance window: 1h 20m to go", false, "soak again: 40m of 2h on stg-hub", "under-way"],
      ["soak:targets", "targets: stg-hub crossed the register's targets in the soak: 1 route over Q1 1 s, Q2 2 s and Q5 0.1%, 4h set aside for its maintenance window; afk soaks it again once the hour of the spell has ended and no probe fails", false, "targets: crossed, soaked again next", "not-yet"],
      ["soak:targets", "targets: stg-hub within the register's Q1 1 s, Q2 2 s and Q5 0.1% since afk soaked it again from 2026-11-29 13:00 UTC: 1 route read, 4h set aside for its maintenance window", true, "targets: within since soaked again", "met"],
      ["soak:targets", "targets: stg-hub has no readings past its warm-up outside its maintenance window since afk soaked it again from 2026-11-29 13:00 UTC yet", false, "targets: soaked again, no reading yet", "not-yet"],
      ["soak:probes", "probes: 1 of 1 on stg-hub not read since afk soaked it again from 2026-11-29 13:00 UTC, 4h set aside for its maintenance window", false, "probes: not read since soaked again", "not-yet"],
    ];
    expect(rows.map(([key, label, met]) => [g(key, label, met).label, g(key, label, met).mark])).toEqual(rows.map(([, , , short, mark]) => [short, mark]));
    // A probes line not soaked again leaves the hours set aside out of its short label.
    expect(g("soak:probes", "probes: 1 of 1 on stg-hub not read since it arrived, 4h set aside for its maintenance window", false).label).toBe("probes: 1 of 1 not read since it arrived");
  });

  it("names the change a step's changes gate keeps for a person's approval, with its place in the line under it (AFK-9593)", () => {
    const [gate] = evidenceGates([{ key: "changes", label: "your approval: fixture_lb.ingress in fixture/dev-2351-chain-prd", met: false, overridable: false, informs: true }]);
    expect(gate).toMatchObject({ label: "your approval: fixture_lb.ingress", detail: "your approval: fixture_lb.ingress in fixture/dev-2351-chain-prd", mark: "not-yet", approval: "changes" });
    expect(evidenceGates([{ key: "changes", label: "2 of 3 changes need your approval", met: false, overridable: false, informs: true }])[0].label).toBe("2 of 3 changes need your approval");
  });

  it("reads a changes gate stored naming no reader as one stored before, marked by its key for each reader's cut (AFK-14591)", () => {
    const g = (label: string, met = false) => evidenceGates([{ key: "changes", label, met, overridable: false, informs: true }])[0];
    expect(g("a Production approver's approval: fixture_lb.ingress in fixture/dev-2351-chain-prd")).toMatchObject({ label: "your approval: fixture_lb.ingress", detail: "your approval: fixture_lb.ingress in fixture/dev-2351-chain-prd", approval: "changes" });
    expect(g("2 of 3 changes need a Production approver's approval")).toMatchObject({ label: "2 of 3 changes need your approval", detail: null, approval: "changes" });
    expect(g("no change needs a Production approver's approval", true)).toMatchObject({ label: "no change needs your approval", mark: "met", approval: "changes" });
    // Any other gate carries no mark.
    expect(evidenceGates([{ key: "soak", label: "soaked 17h of the policy's 24h: 7h to go", met: false, overridable: true }])[0].approval).toBeUndefined();
  });
  it("names the alert that holds a step, and counts down an eval in a fence's cell, as row W1 of AFK-9415's plan words a gate (AFK-9442)", () => {
    const g = (key: string, label: string, met: boolean, detail?: string[]) => evidenceGates([{ key, label, met, overridable: true, ...(detail ? { detail } : {}) }])[0];
    expect(g("alerts", "The hub's node aks-system-82444675-vmss000000 disk 87% full reads bad since 15:42 UTC", false)).toMatchObject({
      label: "alert: The hub's node aks-system-82444675-vmss000000 disk 87% full",
      detail: "The hub's node aks-system-82444675-vmss000000 disk 87% full reads bad since 15:42 UTC",
      mark: "not-yet",
      overridable: true,
    });
    expect(g("alerts", "2 of 5 alert groups read bad", false).label).toBe("alerts: 2 read bad");
    expect(g("alerts", "no reading yet of hub-server:node-disk", false).label).toBe("alerts: no reading yet");
    expect(g("alerts", "none of 5 alert groups reads bad", true).label).toBe("alerts: quiet");
    expect(g("no-eval:c1", "an eval ran in Dev Squad's cell 4m ago: 11m to go", false)).toMatchObject({ label: "eval in Dev Squad's cell: 11m to go", mark: "under-way" });
    expect(g("no-eval:c1", "an eval runs in Dev Squad's cell", false)).toMatchObject({ label: "eval running in Dev Squad's cell", mark: "not-yet" });
    expect(g("no-eval:c1", "no eval in Dev Squad's cell for 15m", true).label).toBe("no eval in Dev Squad's cell");
  });

  it("counts every commit the reading counts, whatever its kind, and never sums one up as all (AFK-2916)", () => {
    const kinds = (Object.keys(LEFT_TO_RANGE) as VerifiedHow[]).filter((how) => how !== "do");
    expect(kinds).toEqual(expect.arrayContaining(["regenerated", "range"]));
    for (const how of kinds) {
      const commits = [{ how: "do" as const }, { how: "do" as const }, { how }, { how }];
      const [g] = evidenceGates([{ key: "verified", label: `4 commits since abc1234: ${verifiedSummary(commits)}`, met: true, overridable: true }]);
      expect(g.label, how).not.toMatch(/all at their Do/);
      const figures = [...g.label.matchAll(/(\d+) /g)].reduce((sum, m) => sum + Number(m[1]), 0);
      expect(figures, `${how}: ${g.label}`).toBe(commits.length);
    }
    // The reading agrees with one, as with many.
    expect(verifiedSummary([{ how: "regenerated" }])).toBe("1 read by the range review, which is the lander's regeneration of what its checks handed back");
    expect(verifiedSummary([{ how: "export" }, { how: "regenerated" }, { how: "regenerated" }, { how: "range" }])).toBe(
      "1 is the lander's export of the store and 3 read by the range review, 2 of which are the lander's regeneration of what its checks handed back",
    );
  });

  it("says the reading in a few words, keeping the whole line as its detail", () => {
    const e = (key: string, label: string, met: boolean) => ({ key, label, met, overridable: true });
    const gates = evidenceGates([
      e("soak", "soaked 2h 4m of the policy's 24h: 21h 56m to go", false),
      e("verified", "12 commits since abc1234: 9 verified at their Do, 1 is the lander's export of the store and 2 read by the range review", true),
      e("verified", "4 commits since abc1234: 4 verified at their Do", true),
      e("verified", "15 commits since abc1234: 5 verified at their Do, 5 are the lander's export of the store, 4 passed by the roles before per-commit review retired and 1 read by the range review", true),
      e("floor:till", "floor: what the App Store sells of dev.afk.till couldn't be read (down), so a floor of 110 can't be judged", false),
      e("tool:backup", "backup passed on prd 2h ago", true),
    ]);
    expect(gates.map((g) => g.label)).toEqual(["soak: 2h 4m of 24h", "verified: 9 at their Do, 1 is the store's export, 2 left for the range review", "verified: all at their Do", "verified: 5 at their Do, 5 are the store's export, 4 by the roles, 1 left for the range review", "floor: can't be judged", "backup: passed"]);
    expect(gates[0].detail).toBe("soaked 2h 4m of the policy's 24h: 21h 56m to go");
    // Regenerated commits count with the range review's (AFK-2916); one commit at its Do; a step that carries none.
    expect(
      evidenceGates([
        e("verified", "6 commits since abc1234: 2 verified at their Do and 4 read by the range review, 1 of which is the lander's regeneration of what its checks handed back", true),
        e("verified", "4 commits since abc1234: 2 verified at their Do and 2 read by the range review, which are the lander's regeneration of what its checks handed back", true),
        e("verified", "1 commit since abc1234: 1 verified at its Do", true),
        e("verified", "3 commits since abc1234: 1 verified at its Do and 2 read by the range review", true),
        e("verified", "0 commits since abc1234: nothing to verify", true),
        // A delivery evaluated before AFK-2916 keeps its old words in its record.
        e("verified", "5 commits since abc1234: 2 verified at their Do, 1 the lander's regeneration of what its checks handed back and 2 read by the range review", true),
        e("verified", "3 commits since abc1234: 2 verified at their Do and 1 the lander's regeneration of what its checks handed back", true),
      ]).map((g) => g.label),
    ).toEqual([
      "verified: 2 at their Do, 4 left for the range review",
      "verified: 2 at their Do, 2 left for the range review",
      "verified: 1 at its Do",
      "verified: 1 at its Do, 2 left for the range review",
      "verified: nothing to verify",
      "verified: 2 at their Do, 3 left for the range review",
      "verified: 2 at their Do, 1 left for the range review",
    ]);
    // A review that read part of the range, and none asked of the commits since.
    expect(evidenceGates([e("range", "range review: a release Verify passed the range to abc1234; no release Verify has read the 3 commits since", false)])[0].label).toBe("range review: not asked for yet");
  });
});
