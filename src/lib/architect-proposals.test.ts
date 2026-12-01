import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PlatformText } from "./wakes";

/**
 * The architect proposes splits and merges (AFK-2434): over a product whose
 * landings are on afk's remote, the lane check finds a part few changes
 * cross, the pair check two repos changed together, and `propose_shape`
 * puts each to the user as the architect's proposal, refused where the
 * reading doesn't support it. Accept writes its Architecture change and
 * tells the architect.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-architect-lane-"));
});

// Whose document it was hears the answer through a live or woken session, which these tests don't start.
vi.mock(import("./sitting"), async (actual) => ({ ...(await actual()), tellOwnerOfAmendments: async () => {} }));

const db = { ...(await import("./store/bound/architect")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/line-speed")), ...(await import("./store/bound/products")), ...(await import("./store/bound/proposals")), ...(await import("./store/bound/sessions")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { laneWorld, runLaneCheck, runPairCheck } = await import("./architect-lane");
const { architectTools } = await import("./tools/architect");
const { productManagerTools } = await import("./tools/product-manager");
const { answerProposalAsPerson } = await import("./proposals");
const { roleWakes } = await import("./role-wakes");
const { ARCHITECTURE_TITLE } = await import("./domain/sessions");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Makes a repo of these commits in order, each adding its files to the one
 * before, in one `git fast-import` rather than three spawns a commit, since
 * each spawn can stall several-fold on a loaded check pod (AFK-5177).
 * Answers each commit's sha.
 */
const commits = (cwd: string, each: Record<string, string>[]) => {
  git(cwd, "init", "-q", "-b", "main");
  const stream = each
    .map((files, i) => {
      const message = Object.keys(files).join(" ");
      const blobs = Object.entries(files).map(([p, text]) => `M 100644 inline ${p}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
      return `commit refs/heads/main\nmark :${i + 1}\ncommitter session <s@afk.invalid> now\ndata ${Buffer.byteLength(message)}\n${message}\n${blobs.join("")}\n`;
    })
    .join("");
  const marks = path.join(cwd, ".git", "fixture-marks");
  execFileSync("git", ["fast-import", "--quiet", "--date-format=now", `--export-marks=${marks}`], { cwd, input: stream });
  const sha = new Map(readFileSync(marks, "utf8").trim().split("\n").map((l) => l.split(" ") as [string, string]));
  return each.map((_, i) => sha.get(`:${i + 1}`)!);
};

const VIEWS = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(web, "Server", "Node", "the app")',
  "```",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| web | Server | The app | `image:app/agent/Dockerfile` |",
].join("\n");

const H = 3_600_000;

/**
 * A product with two repos on afk's remote, `app` (an agent image and its
 * server) and `ops`, and its architect on and accepted. Ten todos landed in
 * the agent alone, and twelve in the server and `ops` together.
 */
async function aProduct() {
  const p = await db.createProduct(`lanes ${Math.random().toString(36).slice(2)}`);
  const session = await db.createSession("product", p.id, "Do", "do");
  const repos: Record<string, string> = {};
  for (const name of ["app", "ops"]) {
    const r = await db.createProductRepo(p.id, name);
    await db.updateProductRepo(p.id, name, { lander: true });
    mkdirSync(r.localPath, { recursive: true });
    repos[name] = r.localPath;
  }
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  const app = commits(repos.app, [
    { "agent/Dockerfile": "FROM node:22\n", "src/index.ts": "x" },
    ...range(10).map((i) => ({ [`agent/f${i}.ts`]: "x" })),
    ...range(12).map((i) => ({ [`src/f${i}.ts`]: "x" })),
  ]);
  const ops = commits(repos.ops, [{ "main.tf": "x" }, ...range(12).map((i) => ({ [`f${i}.tf`]: "x" }))]);
  const land = async (repo: string, ref: string | null, sha: string) => {
    const l = await db.createLanding({ productId: p.id, repoName: repo, sessionId: ref ? session.id : null, ref: ref ? `s/${ref}/` : "store", branch: "b", headSha: sha });
    await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    await new Promise((r) => setTimeout(r, 3));
  };
  await land("app", null, app[0]);
  await land("ops", null, ops[0]);
  for (let i = 0; i < 10; i++) await land("app", `A-${i}`, app[1 + i]);
  for (let i = 0; i < 12; i++) {
    await land("app", `B-${i}`, app[11 + i]);
    await land("ops", `B-${i}`, ops[1 + i]);
  }
  const product = (await db.getProduct(p.id))!;
  for (const name of ["app", "ops"]) await prepareBare(bareRepoPath(product.slug, name), repos[name]);
  await db.setProductRole(p.id, "architect", true);
  const doc = await db.createDoc({ productId: p.id, roleJob: "architect" }, ARCHITECTURE_TITLE, VIEWS);
  await db.setDocAccepted(doc.id, true);
  const architect = await db.createSession("product", p.id, "Architect", "architect");
  const tells: { key: string; task: string }[] = [];
  const world = {
    ...laneWorld,
    tell: async (_id: string, key: string, _label: string, task: PlatformText) => {
      tells.push({ key, task: String(task) });
      return "woke" as const;
    },
  };
  const tool = (name: string) => architectTools(p.id, architect.id).find((t) => t.name === name)!;
  const run = async (name: string, input: Record<string, unknown>) => JSON.parse((await tool(name).run(input as never)) as string);
  return { product: (await db.getProduct(p.id))!, architect, world, tells, tool, run, doc };
}

/** A full lane on `app`: 8 of 20 busy hours over. */
const full = (productId: string) => async () => [{ productId, repo: "app", busyHours: 20, over: 8, peak: 14, holdMs: 7.3 * 60_000 }];

describe("the architect's split", () => {
  it("is told of a part few changes cross, reads its figures from git, and proposes it as its own Inbox item", async () => {
    const t = await aProduct();
    const now = new Date();
    const r = await runLaneCheck(t.product.id, "app", { nowMs: 13 * 60_000, thenMs: 10 * 60_000 }, now, { ...t.world, lanes: full(t.product.id) });
    expect(r).toMatchObject({ ran: true, told: true });
    const state = (await db.getArchitectState(t.product.id))!;
    expect(state.lane?.split.map((s) => [s.key, s.touching, s.crossed])).toEqual([["image:app/agent/Dockerfile", 10, 0]]);
    expect(t.tells[0].key).toBe("architect_lane");

    // The reading supports only what it found.
    await expect(t.run("propose_shape", { kind: "split", part: "image:app/nowhere/Dockerfile", step: "repo", architecture: "AFK-0", title: "t", line: "l" })).rejects.toThrow(
      /not a part of the app repo/,
    );
    const filed = await t.run("file_trust", { title: "The agent gets a repo of its own", body: "why", old_string: '"Server", "Node"', new_string: '"Agent", "Node"' });
    const made = await t.run("propose_shape", {
      kind: "split",
      part: "image:app/agent/Dockerfile",
      step: "repo",
      architecture: filed.ref,
      title: "The agent gets a repo of its own",
      line: "Its landings stop waiting behind the server's.",
      points: ["No recent change crossed its boundary"],
    });
    const proposal = (await db.getProposal(made.proposal))!;
    expect(proposal).toMatchObject({ fromJob: "architect", designId: null, state: "open", figures: { kind: "split", step: "repo", part: { touching: 10, crossed: 0 }, lane: { over: 8, busyHours: 20 } } });

    // The same split twice is one proposal; the product manager can't carry it on.
    await expect(t.run("propose_shape", { kind: "split", part: "image:app/agent/Dockerfile", step: "repo", architecture: filed.ref, title: "t", line: "l" })).rejects.toThrow(/already proposes this/);
    const pm = await db.createSession("product", t.product.id, "PM", "product_manager");
    const propose = productManagerTools(t.product.id, pm.id).find((x) => x.name === "propose")!;
    await expect(propose.run({ proposal: proposal.id, reply: "hi" } as never)).rejects.toThrow(/is the architect's/);

    // Accept writes its Architecture change, and tells the architect, not the product manager.
    const told = vi.spyOn(roleWakes, "tell").mockResolvedValue({ dropped: "none live" } as never);
    const answered = await answerProposalAsPerson(t.product.id, proposal.id, "accepted", null, null);
    expect(answered.ok).toBe(true);
    // Told once the reply is on its way (AFK-7883): the route runs it, so the test does.
    await answered.tell();
    expect(told.mock.calls[0][0]).toEqual({ roleOf: { productId: t.product.id, job: "architect" } });
    expect((await db.getDoc(t.doc.id))!.content).toContain('"Agent", "Node"');
    told.mockRestore();
  });

  it("is refused where the lane isn't under pressure, or nothing was read", async () => {
    const t = await aProduct();
    const filed = await t.run("file_trust", { title: "Split", body: "why", old_string: '"Server", "Node"', new_string: '"Agent", "Node"' });
    const split = { kind: "split", part: "image:app/agent/Dockerfile", step: "repo", architecture: filed.ref, title: "t", line: "l" };
    await expect(t.run("propose_shape", split)).rejects.toThrow(/no lane has been read/);
    await runLaneCheck(t.product.id, "app", null, new Date(), { ...t.world, lanes: async () => [{ productId: t.product.id, repo: "app", busyHours: 20, over: 2, peak: 3, holdMs: 60_000 }] });
    await expect(t.run("propose_shape", split)).rejects.toThrow(/isn't under pressure/);
    expect(t.tells).toEqual([]);
  });
});

describe("the architect's merge", () => {
  it("is told of two repos changed together in more than one change in three, and proposes merging them", async () => {
    const t = await aProduct();
    const filed = await t.run("file_trust", { title: "One repo", body: "why", old_string: '"Server", "Node"', new_string: '"Server and ops", "Node"' });
    const merge = { kind: "merge", repos: ["ops", "app"], architecture: filed.ref, title: "app and ops become one repo", line: "Their changes stop landing twice." };
    await expect(t.run("propose_shape", merge)).rejects.toThrow(/don't change together/);

    const pairs = await runPairCheck(t.product.id, t.world);
    // app is touched by all 22 todos, ops by the 12 that touched both.
    expect(pairs).toMatchObject({ ran: true, pairs: [{ a: "app", b: "ops", either: 22, both: 12 }], told: [{ a: "app", b: "ops" }] });
    expect(t.tells.map((x) => x.key)).toEqual(["architect_merge"]);
    await runPairCheck(t.product.id, t.world);
    expect(t.tells).toHaveLength(1);

    const made = await t.run("propose_shape", merge);
    expect((await db.getProposal(made.proposal))!.figures).toMatchObject({ kind: "merge", pair: { either: 22, both: 12 } });
    // A redraft is a new version, with what changed.
    const again = await t.run("propose_shape", { proposal: made.proposal, changed: ["ops keeps its own chain"] });
    expect(again.version).toBe(2);
  });
});

describe("the lane read (AFK-2434)", () => {
  it("counts busy hours and those over, from landings asked and how long each held the lane", async () => {
    const t = await aProduct();
    const { laneIn } = await import("./line-speed");
    const lanes = await laneIn({ laneHours: db.laneHours }, { from: new Date(Date.now() - 2 * H), to: new Date(Date.now() + H) }, [t.product.id]);
    // Every landing here was asked within a few seconds, so at most two clock hours are busy.
    const app = lanes.find((l) => l.repo === "app")!;
    expect(app.busyHours).toBeGreaterThanOrEqual(1);
    expect(app.busyHours).toBeLessThanOrEqual(2);
    expect(app.peak).toBeGreaterThan(0);
  });
});
