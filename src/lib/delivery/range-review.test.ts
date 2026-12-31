import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RangeReview } from "../domain/chrome-status";
import type { DeliveryChainSpec } from "../domain/delivery-chains";
import type { DocMeta } from "../domain/documents";
import type { RoleJob } from "../domain/jobs";
import type { TerraformTargetSpec } from "../domain/releases";
import type { TextTool } from "../harness-tool";

/**
 * A range review replaces per-commit verdicts (AFK-1749), on a Terraform
 * target in memory (`tfc-stub.ts`) and real git: a commit verified at its Do
 * read through its landing, one that wasn't named to the range review
 * (AFK-1751), the lander's export and the roles' past passes counted, and a
 * release Verify of the range asked for at evaluation,
 * covering a later range inside it, and filing a fix todo per finding on a
 * fail.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-range-"));
  process.env.AFK_HOME = home;
  return { home };
});

// The ops manager's words, as `range-review.ts` tells them, without a session manager to wake (AFK-4518).
const told: { key: string; message: string }[] = [];

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/landings")), ...(await import("../store/bound/products")), ...(await import("../store/bound/range-cover")), ...(await import("../store/bound/range-reviews")), ...(await import("../store/bound/sessions")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { confirmDelivery, evaluateDelivery, refreshRangeLines } = await import("./deliver");
const { chainProblem, describeChain, judgeChain } = await import("./chain");
const { askRangeReview, claimRangeReview, fixTitle, recordRangeReview, setRangeLinesFollower, setRangeReviewStarter } = await import("../range-review");
const { coveringReview } = await import("./range-gate");
const { sweepRangeReviews } = await import("../range-review-sweep");
const { startBackoffMs } = await import("../start-failure");
// Through the seam session-wire.ts sets at boot (AFK-5214).
const { wireSessionFactories } = await import("../session-factories");
wireSessionFactories({
  tellRole: async (_to, key, said) => {
    told.push({ key, message: String(said.message) });
    return { dropped: "none live" };
  },
});
const { resetTfcStub } = await import("./tfc-stub");
const { platformOpsWorld } = await import("../ops-wakes");
const { deliveryTools } = await import("../tools/delivery");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;
const POLICY = {
  opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
  getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by do, ops_manager\ndeliver: prd by do, ops_manager\ndeliver: hub by do, ops_manager\n```\n" }),
};
const DO = { sessionId: "sess-asker", job: "do" };

/** A product with one repo and a chain stg → prd, whose steps name `gates`; the tech lead on unless `roles` says otherwise. */
async function world(gates: DeliveryChainSpec["steps"][number]["gates"], roles: RoleJob[] = ["tech_lead"], targets = ["stg", "prd"]) {
  const p = await db.createProduct(`range ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(path.join(repo.localPath, "aws"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "aws/main.tf"), TF("before"));
  git(repo.localPath, "add", ".");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "Before the chain");
  const baseline = git(repo.localPath, "rev-parse", "HEAD");
  for (const r of roles) await db.setProductRole(p.id, r, true);
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await prepareBare(bare, repo.localPath);
  for (const name of targets) {
    const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `${name}-${product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null };
    await db.putDeliveryTarget(product.id, name, spec);
  }
  const spec: DeliveryChainSpec = { artefact: "infrastructure", steps: targets.map((target) => ({ target, gates })) };
  expect(chainProblem("infra", spec, await db.listDeliveryTargets(product.id), [])).toBeNull();
  await db.putDeliveryChain(product.id, "infra", spec, "infra", baseline);
  let n = 0;
  /**
   * One commit on main, as the lander leaves it: its trailer naming
   * `session`, and, where `landing` says, a landing row that landed at it,
   * with a Verify pass where `verified`.
   */
  const land = async (message: string, opts: { session?: string; landing?: "verified" | "unverified" | "none"; ref?: string; file?: string } = {}) => {
    const file = opts.file ?? "aws/main.tf";
    mkdirSync(path.dirname(path.join(repo.localPath, file)), { recursive: true });
    writeFileSync(path.join(repo.localPath, file), file === "aws/main.tf" ? TF(`bucket-${++n}`) : `${message} ${++n}\n`);
    git(repo.localPath, "add", ".");
    const body = opts.session ? `${message}\n\nAfk-Todo: T-${n}\nAfk-Session: ${opts.session}` : message;
    git(repo.localPath, ...AUTHOR, "commit", "-qm", body);
    const sha = git(repo.localPath, "rev-parse", "HEAD");
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    if (opts.landing && opts.landing !== "none") {
      const l = await db.createLanding({ productId: product.id, repoName: "infra", sessionId: opts.session ?? null, ref: opts.ref ?? `T-${n}`, branch: "b", headSha: sha, verificationId: opts.landing === "verified" ? `verify-${n}` : null });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    }
    return sha;
  };
  return { product, land, bare };
}

const started: RangeReview[] = [];
beforeEach(() => {
  resetTfcStub();
  started.length = 0;
  told.length = 0;
  setRangeReviewStarter(async (r) => {
    started.push(r);
  });
  // As the range review sweep's clock sets it at boot (AFK-5214).
  setRangeLinesFollower((ended) => refreshRangeLines(ended.review.productId, undefined, ended));
});

/** A review passed by a release Verify's session. */
async function pass(r: RangeReview) {
  const session = await run(r);
  expect(await recordRangeReview(session, { verdict: "pass", findings: [] })).toMatchObject({ outcome: "passed" });
}

/** A release Verify's session, as the session manager starts one: its row, and the review marked running on it. */
async function run(r: RangeReview) {
  const s = await db.createSession("product", r.productId, "Verify the range", "verify");
  expect(await db.startRangeReviewRow(r.id, s.id)).toBe(true);
  return s.id;
}

/** The reviews started for one world's product, each once: a sweep's tick starts every product's queued ones, a review it just asked included. */
const of = (w: { product: { id: string } }) => [...new Map(started.filter((r) => r.productId === w.product.id).map((r) => [r.id, r])).values()];

const BOTH: DeliveryChainSpec["steps"][number]["gates"] = [{ gate: "verified" }, { gate: "range" }];

describe("the verified gate", () => {
  it("reads each commit verified at its Do through the landing that carried it", async () => {
    const w = await world(BOTH);
    await w.land("First change", { session: "sess-a", landing: "verified" });
    const v = await w.land("Second change", { session: "sess-b", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const line = d.evidence.find((e) => e.key === "verified")!;
    expect(line).toMatchObject({ met: true, label: expect.stringMatching(/^2 commits since \w{7}: 2 verified at their Do$/) });
    expect(line.detail).toEqual([expect.stringMatching(/Second change — verified at its Do$/), expect.stringMatching(/First change — verified at its Do$/)]);
    expect(started[0].ranges[0].unverified).toBeUndefined();
  });

  it("names a commit no Verify read to the range review, which asks no role (AFK-1751)", async () => {
    const w = await world(BOTH);
    const done = await w.land("A Do's change", { session: "sess-a", landing: "verified" });
    // A role's landing (no Verify), and a commit that reached main some other way.
    const role = await w.land("A role's change", { session: "sess-role", landing: "unverified" });
    const v = await w.land("Caught up from the git of record");
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const line = d.evidence.find((e) => e.key === "verified")!;
    expect(line).toMatchObject({ met: true, label: expect.stringMatching(/: 1 verified at its Do and 2 read by the range review$/) });
    expect(line.detail).toEqual([
      expect.stringMatching(/Caught up from the git of record — not verified at its Do, so the range review reads it$/),
      expect.stringMatching(/A role's change — not verified at its Do, so the range review reads it$/),
      expect.stringMatching(/A Do's change — verified at its Do$/),
    ]);
    // The release Verify is told which, newest first, and the Do's isn't among them.
    expect(started[0].ranges[0].unverified).toEqual([{ sha: v }, { sha: role }]);
    expect(started[0].ranges[0].unverified?.some((c) => c.sha === done)).toBe(false);
    // So the step holds on the range review, not on the verified line.
    expect(d.evidence.find((e) => e.key === "range")?.met).toBe(false);
    // The review it asked for now covers the range, so the stored line carries no-review's mark no longer (AFK-4489).
    expect(d.evidence.find((e) => e.key === "range")).not.toHaveProperty("untilReevaluated");
  });

  it("doesn't count a commit whose trailer names another session than its landing", async () => {
    const w = await world(BOTH);
    // A commit the Do's landing carried but didn't write: it reached main inside another's stretch.
    const other = await w.land("Someone else's commit", { session: "sess-other" });
    const v = await w.land("The Do's change", { session: "sess-a", landing: "verified" });
    const line = (await evaluateDelivery(w.product, "stg", v, DO, POLICY)).evidence.find((e) => e.key === "verified")!;
    expect(line.label).toMatch(/: 1 verified at its Do and 1 read by the range review$/);
    expect(started[0].ranges[0].unverified).toEqual([{ sha: other }]);
  });

  it("asks a fresh review where one asked before AFK-1751 read none of the range's unverified commits on their own", async () => {
    const w = await world(BOTH);
    const v = await w.land("Caught up from the git of record");
    const first = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(first.evidence.find((e) => e.key === "range")?.met).toBe(false);
    // As a review recorded before this change stands: the same range, passed, with no unverified list.
    const old = await db.createRangeReview({ productId: w.product.id, chain: "infra", target: "stg", ranges: [{ ...started[0].ranges[0], unverified: undefined }], askedBy: null });
    await pass(old);
    await db.endRangeReview(started[0].id, "lapsed", [], null);
    started.length = 0;
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "range")?.met).toBe(false);
    expect(started).toHaveLength(1);
    expect(started[0].ranges[0].unverified).toEqual([{ sha: v }]);
  });

  it("counts the lander's own export of the store, and nothing else that names its ref", async () => {
    const w = await world(BOTH);
    const exported = await w.land("docs/store re-exported from the store", { landing: "unverified", ref: "afk-docs", file: "docs/store/README.md" });
    // Under the export's ref but changing code: not the export, so the range review reads it.
    const posing = await w.land("Not really the export", { landing: "unverified", ref: "afk-docs" });
    const d = await evaluateDelivery(w.product, "stg", posing, DO, POLICY);
    const line = d.evidence.find((e) => e.key === "verified")!;
    expect(line.label).toMatch(/: 1 is the lander's export of the store and 1 read by the range review$/);
    expect(line.detail?.[1]).toMatch(new RegExp(`^${exported.slice(0, 7)} .* — the lander's export of the store$`));
    expect(started[0].ranges[0].unverified).toEqual([{ sha: posing }]);
  });

  it("counts a pass the roles recorded before per-commit review retired, and hands a standing fail to the range review", async () => {
    const w = await world(BOTH);
    const passed = await w.land("Passed by the tech lead");
    const failed = await w.land("Failed by the Security lead");
    for (const [sha, role, verdict, note] of [
      [passed, "tech_lead", "pass", "fine"],
      [failed, "tech_lead", "pass", "fine"],
      [failed, "security_lead", "fail", "opens the door to anyone"],
    ] as const) {
      await db.recordVerdict({ productId: w.product.id, repo: "infra", sha, role, verdict, note, sessionId: "review" });
    }
    const d = await evaluateDelivery(w.product, "stg", failed, DO, POLICY);
    const line = d.evidence.find((e) => e.key === "verified")!;
    expect(line.label).toMatch(/: 1 passed by the roles before per-commit review retired and 1 read by the range review$/);
    expect(line.detail?.[0]).toMatch(/Failed by the Security lead — not verified at its Do, so the range review reads it; failed by Security lead: opens the door to anyone$/);
    expect(started[0].ranges[0].unverified).toEqual([{ sha: failed, note: "failed by Security lead: opens the door to anyone" }]);
  });

  it("reads a stored verdicts gate as verified and range, and refuses either way of declaring it again", async () => {
    const w = await world([{ gate: "soak" }]);
    const chain = (await db.listDeliveryChains(w.product.id))[0];
    // As a chain declared before AFK-1751 stands in the store.
    await db.putDeliveryChain(w.product.id, "infra", { ...chain.spec, steps: [{ target: "stg", gates: [{ gate: "verdicts" }] }, chain.spec.steps[1]] }, "infra", chain.baseline);
    const v = await w.land("One change");
    const stg = (await db.getDeliveryTarget(w.product.id, "stg"))!;
    const j = (await judgeChain({ product: w.product, target: stg, version: v, prior: null, schedule: null, git: w.bare }))!;
    expect(j.evidence.map((e) => e.key)).toEqual(["step", "verified", "range"]);
    expect(describeChain("infra", (await db.listDeliveryChains(w.product.id))[0].spec)[1]).toMatch(/release Verify passed the range/);
    const targets = await db.listDeliveryTargets(w.product.id);
    expect(chainProblem("infra", { artefact: "x", steps: [{ target: "stg", gates: [{ gate: "verdicts" }] }] }, targets, [])).toMatch(/retired with per-commit review/);
    expect(chainProblem("infra", { artefact: "x", steps: [{ target: "stg", gates: [{ gate: "verified" }] }] }, targets, [])).toMatch(/verified needs range beside it/);
  });
});

describe("the range gate", () => {
  it("asks for a release Verify at evaluation, holds until it passes, and lets a later range inside it through", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const first = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(first.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, label: expect.stringMatching(/^range review: a release Verify for stg \(chain infra\) is reading 1 commit since \w{7}, starting$/) });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ target: "stg", chain: "infra", askedBy: "sess-asker", ranges: [{ repo: "infra", to: v, commits: 1 }] });

    // Evaluated again before it ends: the same review, not a second.
    const twice = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(started).toHaveLength(1);
    const refused = await confirmDelivery(w.product, twice.id, { changeSet: twice.changeText, what: "to stg" }, DO, undefined, { world: POLICY });
    expect(refused.state).toBe("refused");

    const session = await run(started[0]);
    expect(await recordRangeReview(session, { verdict: "pass", findings: [], note: "Nothing meets." })).toMatchObject({ outcome: "passed" });
    const again = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(again.evidence.find((e) => e.key === "range")).toMatchObject({ met: true, label: expect.stringMatching(/^range review: a release Verify for stg \(chain infra\) passed 1 commit since/) });
    expect((await confirmDelivery(w.product, again.id, { changeSet: again.changeText, what: "to stg" }, DO, undefined, { world: POLICY })).state).toBe("delivered");

    // prd's range starts at what it runs (nothing yet, so the baseline): the same range, so the same review covers it.
    const prd = await evaluateDelivery(w.product, "prd", v, DO, POLICY);
    expect(prd.evidence.find((e) => e.key === "range")?.met).toBe(true);
    expect(started).toHaveLength(1);
  });

  it("holds a session's confirm while its review reads, its card's Accept unspent, and runs on that Accept once the review passes (AFK-6580)", async () => {
    const ASK = { ...POLICY, getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by do, ops_manager, ask\n```\n" }) };
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, ASK);
    // The Accept a person gave on the stored card, as the identical call takes it (AFK-2452): spent only with the write.
    const accept = { taken: 0, spent: 0 };
    const approve = async () => {
      accept.taken++;
      return { approved: true, held: { spendWith: async <T>(write: () => Promise<T>) => (accept.spent++, write()), void: async () => {}, release: async () => {} } };
    };
    const confirm = () => confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, approve, { world: ASK, holdOnWaits: true });

    expect(d.heldAt).toBeNull();
    const held = await confirm();
    expect(held).toMatchObject({ state: "held", note: expect.stringMatching(/stg's evidence waits on range review: a release Verify for stg \(chain infra\) is reading 1 commit since \w{7}, starting\./) });
    expect((await db.getDelivery(d.id))!.state).toBe("evaluated");
    expect(accept).toEqual({ taken: 0, spent: 0 });
    // Recorded, so the ops manager's confirm and Promote wakes fall due once more for it (AFK-8400).
    const heldAt = (await db.getDelivery(d.id))!.heldAt;
    expect(heldAt).not.toBeNull();
    expect(held.state === "held" && held.delivery.heldAt).toBe(heldAt);

    await pass(started[0]);
    expect((await confirm()).state).toBe("delivered");
    expect(accept).toEqual({ taken: 1, spent: 1 });
  });

  it("holds the deliver tool's confirming call while the review reads, and says so in its description (AFK-6580)", async () => {
    const ASK = { ...POLICY, getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by do, ops_manager, ask\n```\n" }) };
    const stand = [vi.spyOn(platformOpsWorld, "opsPolicyFor").mockImplementation(ASK.opsPolicyFor), vi.spyOn(platformOpsWorld, "getDoc").mockImplementation(ASK.getDoc as never)];
    try {
      const w = await world([{ gate: "range" }]);
      const v = await w.land("One change", { session: "sess-a", landing: "verified" });
      const session = await db.createSession("product", w.product.id, "the ops manager", "ops_manager");
      const d = await evaluateDelivery(w.product, "stg", v, { sessionId: session.id, job: "ops_manager" }, ASK);
      const accept = { taken: 0 };
      const tool = deliveryTools({ productId: w.product.id, sessionId: session.id, approve: async () => (accept.taken++, { approved: true }) }).find((t) => t.name === "deliver") as TextTool;
      expect(tool.description).toMatch(/`held` where a card on another target in its cluster holds it, or where every unmet line of its evidence is one a wait lifts \(a range review reading, a soak counting\), naming them: nothing ran, the delivery stays evaluated and an Accept on its card stays unspent, so make the identical call again once they're met/);

      const said = await tool.run({ delivery: d.id, change_set: d.changeText, what: "to stg" } as never);
      expect(said).toMatch(/Nothing ran, and delivery \S+ stays evaluated: stg's evidence waits on range review: .*an Accept on its card stays for that call\./);
      expect((await db.getDelivery(d.id))!.state).toBe("evaluated");
      expect(accept.taken).toBe(0);
    } finally {
      for (const s of stand) s.mockRestore();
    }
  });

  it("refuses a session's confirm whose review failed, which no wait lifts (AFK-6580)", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const session = await run(started[0]);
    const finding = { id: "F1", kind: "security" as const, severity: "blocker" as const, rule: "Security standard: nothing is public by default", where: "infra aws/main.tf", why: "The bucket is public.", fix: "Make it private.", title: "The bucket is public" };
    expect(await recordRangeReview(session, { verdict: "send_back", findings: [finding] })).toMatchObject({ outcome: "failed" });
    expect((await db.getDelivery(d.id))!.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, untilReevaluated: true });
    expect((await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: POLICY, holdOnWaits: true })).state).toBe("refused");
  });

  it("covers only steps of its own chain: another chain's review of a range nesting in it asks that chain's own (AFK-2348)", async () => {
    const w = await world([{ gate: "range" }]);
    // A second chain on the same repo, from the same baseline, delivering to ops.
    await db.putDeliveryTarget(w.product.id, "ops", { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `ops-${w.product.slug}`, repo: "infra", directory: "aws", credential: token, config: null, health: null });
    await db.putDeliveryChain(w.product.id, "other", { artefact: "other infrastructure", steps: [{ target: "ops", gates: [{ gate: "range" }] }] }, "infra", git(w.bare, "rev-list", "--max-parents=0", "main"));
    const policy = { ...POLICY, getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by do, ops_manager\ndeliver: prd by do, ops_manager\ndeliver: ops by do, ops_manager\n```\n" }) };
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    await evaluateDelivery(w.product, "stg", v, DO, policy);
    expect(started).toHaveLength(1);
    await pass(started[0]);
    const stg = await evaluateDelivery(w.product, "stg", v, DO, policy);
    expect(stg.evidence.find((e) => e.key === "range")).toMatchObject({ met: true, label: expect.stringMatching(/^range review: a release Verify for stg \(chain infra\) passed 1 commit since/) });

    // ops's range is the same as stg's, but infra's review read it at stg: other's own is asked.
    const ops = await evaluateDelivery(w.product, "ops", v, DO, policy);
    expect(ops.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, label: expect.stringMatching(/^range review: a release Verify for ops \(chain other\) is reading 1 commit since \w{7}, starting$/) });
    expect(started).toHaveLength(2);
    expect(started[1]).toMatchObject({ chain: "other", target: "ops", ranges: [{ repo: "infra", to: v }] });
    expect(await coveringReview(w.product.id, "other", started[1].ranges, new Map([["infra", w.bare]]))).toMatchObject({ id: started[1].id });

    // A later step of infra's chain is still covered by its own review, and asks none.
    const prd = await evaluateDelivery(w.product, "prd", v, DO, policy);
    expect(prd.evidence.find((e) => e.key === "range")).toMatchObject({ met: true, label: expect.stringMatching(/a release Verify for stg \(chain infra\) passed/) });
    expect(started).toHaveLength(2);
  });

  it("fails a range with findings, files a fix todo for each, and holds the delivery on them", async () => {
    const w = await world([{ gate: "range" }]);
    await w.land("Rename the bucket", { session: "sess-a", landing: "verified" });
    const v = await w.land("Read the old bucket name", { session: "sess-b", landing: "verified" });
    await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const session = await run(started[0]);
    const finding = { id: "F1", kind: "verification" as const, severity: "blocker" as const, rule: "Verification standard: a change leaves what reads it working", where: "infra aws/main.tf", why: "The second change reads the name the first one renamed. Every read fails.", fix: "Read the new name.", title: "Bucket reads use the name before the rename" };
    const out = await recordRangeReview(session, { verdict: "send_back", findings: [finding] });
    if (typeof out === "string") throw new Error(out);
    expect(out.outcome).toBe("failed");
    expect(out.review.fixTodos).toHaveLength(1);
    const fix = (await db.getTodo(out.review.fixTodos[0]))!;
    // The finding's own headline, as written: who filed it is the body's first line, not a prefix (AFK-2059).
    expect(fix.title).toBe("Bucket reads use the name before the rename");
    expect(fix.body).toMatch(/^Filed by the release Verify of the range to stg/);
    expect(fix.body).toContain("Read the new name.");

    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const line = d.evidence.find((e) => e.key === "range")!;
    expect(line).toMatchObject({ met: false, label: expect.stringMatching(new RegExp(`failed 2 commits since \\w{7} with 1 finding, filed as ${out.review.fixTodos[0]}$`)) });
    expect(line.detail?.[0]).toMatch(/^F1 \(blocker, verification\)/);
    expect(started).toHaveLength(1);
    // Recorded once.
    expect(await recordRangeReview(session, { verdict: "pass", findings: [] })).toMatch(/already ended/);
  });

  it("rewrites the line of a delivery evaluated while its review read, once the review ends (AFK-2496)", async () => {
    const w = await world([{ gate: "range" }, { gate: "verified" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const before = d.evidence.map((e) => e.key);
    expect(d.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, label: expect.stringMatching(/reading 1 commit since \w{7}, starting$/) });
    const session = await run(started[0]);
    expect(await recordRangeReview(session, { verdict: "pass", findings: [], note: "Nothing meets." })).toMatchObject({ outcome: "passed" });

    // No second evaluation: the same delivery reads the pass, and only its range line changed.
    const now = (await db.getDelivery(d.id))!;
    expect(now.state).toBe("evaluated");
    expect(now.evidence.map((e) => e.key)).toEqual(before);
    expect(now.evidence.find((e) => e.key === "range")).toMatchObject({ met: true, label: expect.stringMatching(/^range review: a release Verify for stg \(chain infra\) passed 1 commit since/), detail: ["Nothing meets."] });
    expect(now.evidence.find((e) => e.key === "verified")).toEqual(d.evidence.find((e) => e.key === "verified"));
    expect(started).toHaveLength(1);
    expect((await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: POLICY })).state).toBe("delivered");
  });

  it("rewrites it to a fail, and to asking again where the review lapsed, and leaves a delivery moved on alone (AFK-2496)", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const finding = { id: "F1", kind: "verification" as const, severity: "blocker" as const, rule: "r", where: "infra aws/main.tf", why: "It breaks.", fix: "Mend it.", title: "It breaks" };
    const out = await recordRangeReview(await run(started[0]), { verdict: "send_back", findings: [finding] });
    if (typeof out === "string") throw new Error(out);
    expect((await db.getDelivery(d.id))!.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, label: expect.stringMatching(new RegExp(`failed 1 commit since \\w{7} with 1 finding, filed as ${out.review.fixTodos[0]}$`)) });

    const v2 = await w.land("Mend it", { session: "sess-b", landing: "verified" });
    const d2 = await evaluateDelivery(w.product, "stg", v2, DO, POLICY);
    const second = started.find((r) => r.ranges[0].to === v2)!;
    await run(second);
    expect((await sweepRangeReviews(Date.now(), async (r) => r.id === second.id)).lapsed).toContain(second.id);
    // The lapse asks again in the same tick (AFK-4518), so the line names the review it asked.
    expect((await db.getDelivery(d2.id))!.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, label: expect.stringMatching(/reading 2 commits since \w{7}, starting$/) });
    // The first evaluation was superseded by the second, so its line stays as it was.
    expect((await db.getDelivery(d.id))!.state).toBe("superseded");
    expect(await db.setEvaluatedEvidence(d.id, [])).toBe(false);
  });

  it("titles a fix todo whose finding has no headline from its first sentence, cut at a word and with no prefix", () => {
    const why = "Release and plan Verify sessions have no todo, so they are counted as exploration spend, yet their money lands elsewhere. More follows.";
    const title = fixTitle({ why });
    expect(title).toBe("Release and plan Verify sessions have no todo, so they are counted as…");
    expect(title.length).toBeLessThanOrEqual(81);
    expect(fixTitle({ why: "Short and whole. Then more." })).toBe("Short and whole.");
    expect(fixTitle({ why, title: "  " })).toBe(title);
  });

  it("starts a review whose start didn't come up from its clock, and lapses one whose session ended", async () => {
    const w = await world([{ gate: "range" }]);
    setRangeReviewStarter(async () => {
      throw new Error("no room");
    });
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    setRangeReviewStarter(async (r) => {
      started.push(r);
    });
    // Once the failed start's backoff has run (AFK-4781).
    const tick = await sweepRangeReviews(Date.now() + startBackoffMs(1) + 1, async () => false);
    expect(started.map((r) => r.target)).toContain("stg");
    expect(tick.started.length).toBeGreaterThan(0);

    const mine = started.find((r) => r.productId === w.product.id)!;
    await run(mine);
    started.length = 0;
    expect((await sweepRangeReviews(Date.now(), async (r) => r.id === mine.id)).lapsed).toContain(mine.id);
    // Lapsed counts for nothing: the delivery still evaluated asks for a fresh one in the same tick (AFK-4518), and an evaluation meanwhile takes it.
    expect(of(w)).toHaveLength(1);
    expect(of(w)[0].id).not.toBe(mine.id);
    await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(of(w)).toHaveLength(1);
  });

  it("asks a covering review in the tick that lapses one, for a hub delivery still evaluated (AFK-4518)", async () => {
    const w = await world([{ gate: "range" }], ["tech_lead"], ["hub"]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "hub", v, DO, POLICY);
    const first = of(w)[0];
    await run(first);
    const tick = await sweepRangeReviews(Date.now(), async (r) => r.id === first.id);
    expect(tick.lapsed).toContain(first.id);
    // No evaluating or confirming call: the tick asked it, as the evaluation did, told to the evaluation's session.
    expect(of(w)).toHaveLength(2);
    expect(of(w)[1]).toMatchObject({ target: "hub", chain: "infra", askedBy: "sess-asker", ranges: first.ranges });
    expect(of(w)[1].id).not.toBe(first.id);
    const now = (await db.getDelivery(d.id))!;
    expect(now.state).toBe("evaluated");
    const line = now.evidence.find((e) => e.key === "range")!;
    expect(line).toMatchObject({ met: false, label: expect.stringMatching(/^range review: a release Verify for hub \(chain infra\) is reading 1 commit since \w{7}, starting$/) });
    expect(line.untilReevaluated).toBeUndefined();
    // AFK-2337's claim still holds: the evaluation that follows takes the same review.
    await evaluateDelivery(w.product, "hub", v, DO, POLICY);
    expect(of(w)).toHaveLength(2);
    expect(told).toEqual([]);
  });

  it("asks nothing for a lapse whose range no evaluated delivery still names (AFK-4518)", async () => {
    const w = await world([{ gate: "range" }]);
    const v1 = await w.land("One change", { session: "sess-a", landing: "verified" });
    await evaluateDelivery(w.product, "stg", v1, DO, POLICY);
    const old = of(w)[0];
    const v2 = await w.land("Another", { session: "sess-b", landing: "verified" });
    // Evaluating v2 supersedes v1's delivery, and asks its own review.
    const d2 = await evaluateDelivery(w.product, "stg", v2, DO, POLICY);
    expect(of(w)).toHaveLength(2);
    await run(old);
    expect((await sweepRangeReviews(Date.now(), async (r) => r.id === old.id)).lapsed).toContain(old.id);
    expect(of(w)).toHaveLength(2);
    expect((await db.getDelivery(d2.id))!.evidence.find((e) => e.key === "range")).toMatchObject({ label: expect.stringMatching(/reading 2 commits since \w{7}, starting$/) });
  });

  it("asks once after a lapse, and on a second lapse asks nothing and tells the asker and the ops manager once (AFK-4518)", async () => {
    const w = await world([{ gate: "range" }], ["tech_lead", "ops_manager"]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const first = of(w)[0];
    await run(first);
    await sweepRangeReviews(Date.now(), async (r) => r.id === first.id);
    const second = of(w)[1];
    expect(second).toBeDefined();
    await run(second);
    expect((await sweepRangeReviews(Date.now(), async (r) => r.id === second.id)).lapsed).toContain(second.id);
    // Bounded: a review dying on its own range would die every tick.
    expect(of(w)).toHaveLength(2);
    expect((await db.getDelivery(d.id))!.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, untilReevaluated: true, label: expect.stringMatching(/no release Verify has read 1 commit since \w{7} yet/) });
    expect(told).toHaveLength(1);
    expect(told[0].key).toBe(`range_review_lapsed_again:${d.id}`);
    expect(told[0].message).toMatch(/^The evaluated delivery to stg is still waiting on a release Verify of 1 commit since \w{7}\. 2 of them have lapsed since it was evaluated/);

    // Another review's end re-reads the line, and neither asks nor tells again.
    const other = await w.land("Elsewhere", { session: "sess-c", landing: "verified" });
    await evaluateDelivery(w.product, "prd", other, DO, POLICY);
    const third = of(w).find((r) => r.target === "prd")!;
    await run(third);
    await sweepRangeReviews(Date.now(), async (r) => r.id === third.id);
    expect(told).toHaveLength(1);
    expect(of(w).filter((r) => r.target === "stg")).toHaveLength(2);

    // An evaluation keeps asking as before: the bound is the lapse's alone.
    await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(of(w).filter((r) => r.target === "stg")).toHaveLength(3);
  });

  it("asks nothing after a lapse whose session a person ended (AFK-4518)", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    const first = of(w)[0];
    const session = await run(first);
    await db.appendSessionEvent(session, "session_ended", { by: "you" });
    expect((await sweepRangeReviews(Date.now(), async (r) => r.id === first.id)).lapsed).toContain(first.id);
    expect(of(w)).toHaveLength(1);
    expect((await db.getDelivery(d.id))!.evidence.find((e) => e.key === "range")).toMatchObject({ met: false, label: expect.stringMatching(/no release Verify has read 1 commit since \w{7} yet/) });
  });

  it("writes only the range line, so another line written between its read and its write stands (AFK-4518)", async () => {
    const w = await world([{ gate: "range" }, { gate: "verified" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect(d.evidence.find((e) => e.key === "verified")).toBeDefined();
    await run(of(w)[0]);
    // The review passes without its own re-read, so the refresh below is the one that writes the pass.
    expect(await db.endRangeReview(of(w)[0].id, "passed", [], null)).toBe(true);
    // The other writer (as the replays clock writes `journeys-replayed`) lands after the refresh read the delivery and before it writes.
    const meanwhile = { key: "verified", label: "verified: written meanwhile", met: true, overridable: true };
    let wrote = false;
    const interleaving = {
      ...POLICY,
      getDoc: async () => {
        if (!wrote) {
          wrote = true;
          expect(await db.setEvaluatedLine(d.id, meanwhile)).toBe(true);
        }
        return POLICY.getDoc();
      },
    };
    expect(await refreshRangeLines(w.product.id, interleaving as typeof POLICY)).toEqual([d.id]);
    expect(wrote).toBe(true);
    const now = (await db.getDelivery(d.id))!;
    expect(now.evidence.find((e) => e.key === "verified")).toEqual(meanwhile);
    expect(now.evidence.find((e) => e.key === "range")).toMatchObject({ met: true, label: expect.stringMatching(/^range review: a release Verify for stg \(chain infra\) passed 1 commit since/) });
    expect(now.evidence.map((e) => e.key)).toEqual(d.evidence.map((e) => e.key));
  });

  it("says both lines on the chain's card, and a step naming both delivers once both are met", async () => {
    const w = await world([{ gate: "range" }, { gate: "verified" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const session = await (async () => {
      await evaluateDelivery(w.product, "stg", v, DO, POLICY);
      return run(started[0]);
    })();
    await recordRangeReview(session, { verdict: "pass", findings: [] });
    const d = await evaluateDelivery(w.product, "stg", v, DO, POLICY);
    expect((await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "to stg" }, DO, undefined, { world: POLICY })).state).toBe("delivered");
    expect(describeChain("infra", (await db.listDeliveryChains(w.product.id))[0].spec)[1]).toBe(
      "1. stg needs: on main; a release Verify passed the range as a whole, with the code it runs at a pin; every commit, and every commit of the code it runs at a pin, was verified at its Do, or is read by the range review",
    );
  });
});

describe("asking for a release Verify (AFK-2337)", () => {
  /** A range of `infra` from its commit before `to`, naming `unverified` where given. */
  const rangeTo = (w: Awaited<ReturnType<typeof world>>, to: string, unverified?: string[]) => ({
    chain: "infra",
    ranges: [{ repo: "infra", from: git(w.bare, "rev-parse", `${to}^`), to, commits: 1, ...(unverified ? { unverified: unverified.map((sha) => ({ sha })) } : {}) }],
  });
  const gitsOf = (w: Awaited<ReturnType<typeof world>>) => new Map([["infra", w.bare]]);

  it("gives two asks at once one review, and both callers get it back", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const ask = rangeTo(w, v);
    const [a, b] = await Promise.all([askRangeReview(w.product, "stg", ask, gitsOf(w), "sess-a"), askRangeReview(w.product, "prd", ask, gitsOf(w), "sess-b")]);
    expect(b.id).toBe(a.id);
    expect(started.map((r) => r.id)).toEqual([a.id]);
    expect(await db.rangeReviewsTo(w.product.id, "infra", v, "infra")).toHaveLength(1);
  });

  it("asks again where the review that got in first doesn't cover its range", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("Caught up from the git of record");
    // The first names no commit to read on its own, so it covers nothing of the second's, which names v.
    const [first, second] = await Promise.all([askRangeReview(w.product, "stg", rangeTo(w, v), gitsOf(w), null), askRangeReview(w.product, "prd", rangeTo(w, v, [v]), gitsOf(w), null)]);
    expect(second.id).not.toBe(first.id);
    expect(second.ranges[0].unverified).toEqual([{ sha: v }]);
    expect(started).toHaveLength(2);
    // Asked again, the second's covers both.
    expect((await askRangeReview(w.product, "stg", rangeTo(w, v), gitsOf(w), null)).id).toBe(second.id);
    expect(started).toHaveLength(2);
  });

  it("keeps one under way per target with `oneUnderWay`, for two asks at once of different tips", async () => {
    const w = await world([{ gate: "range" }]);
    const a = await w.land("One change", { session: "sess-a", landing: "verified" });
    const b = await w.land("A later change", { session: "sess-b", landing: "verified" });
    const claims = await Promise.all([a, b].map((v) => claimRangeReview(w.product, "install-now", rangeTo(w, v), gitsOf(w), null, { oneUnderWay: true })));
    expect(claims.filter((c) => c.asked)).toHaveLength(1);
    expect(claims.find((c) => !c.asked)).toMatchObject({ by: "under_way", review: { id: started[0].id } });
    expect(started).toHaveLength(1);
  });

  it("refuses an insert where a review the check didn't read has appeared, and takes one it read", async () => {
    const w = await world([{ gate: "range" }]);
    const v = await w.land("One change", { session: "sess-a", landing: "verified" });
    const input = { productId: w.product.id, target: "stg", askedBy: null, ...rangeTo(w, v) };
    const there = await db.createRangeReview(input);
    expect(await db.createRangeReviewUnlessAsked(input, { read: [], oneUnderWay: false })).toBeNull();
    // Another chain's review to the same tip covers nothing of this chain's, so it refuses nothing (AFK-2348).
    expect(await db.createRangeReviewUnlessAsked({ ...input, chain: "other", target: "ops" }, { read: [], oneUnderWay: false })).toMatchObject({ state: "queued", chain: "other" });
    expect(await db.createRangeReviewUnlessAsked(input, { read: [there.id], oneUnderWay: false })).toMatchObject({ state: "queued", target: "stg" });
    // A lapsed review refuses nothing; under way, one of the target's refuses with `oneUnderWay` whatever its tip.
    await db.endRangeReview(there.id, "lapsed", [], null);
    const other = await w.land("A later change", { session: "sess-b", landing: "verified" });
    const later = { ...input, ...rangeTo(w, other) };
    expect(await db.createRangeReviewUnlessAsked(later, { read: [], oneUnderWay: true })).toBeNull();
    expect(await db.createRangeReviewUnlessAsked(later, { read: [], oneUnderWay: false })).not.toBeNull();
  });

  it("prefers a failed review covering a range to a passed one, whichever is newer", async () => {
    for (const failedFirst of [true, false]) {
      const w = await world([{ gate: "range" }]);
      const v = await w.land("One change", { session: "sess-a", landing: "verified" });
      const input = { productId: w.product.id, target: "stg", askedBy: null, ...rangeTo(w, v) };
      const older = await db.createRangeReview(input);
      const newer = await db.createRangeReview(input);
      const [failed, passed] = failedFirst ? [older, newer] : [newer, older];
      await db.endRangeReview(failed.id, "failed", [], null);
      await db.endRangeReview(passed.id, "passed", [], null);
      expect((await coveringReview(w.product.id, "infra", input.ranges, gitsOf(w)))?.id).toBe(failed.id);
    }
  });
});
