import { writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerraformTargetSpec } from "../domain/releases";
import type { HeldAccept } from "../stored-card";
import { writeCommit } from "../git-objects-testing";

/**
 * Deliveries (AFK-636) end to end against a Terraform Cloud that lives in
 * memory (`tfc-stub.ts`) and real git: evaluate, judge, execute exactly,
 * verify, and the record each leaves. Its fixtures are `delivery-testing.ts`,
 * shared with the other kinds' files beside it (AFK-9565).
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-"));
  process.env.AFK_HOME = home;
  // The stand-in kubectl answers at once, so a running Job is read every 20 ms rather than production's 5 s (AFK-3620).
  process.env.AFK_DELIVERY_JOB_POLL_MS = "20";
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

// A finished delivery meets its waits by nudging the sweeps' clocks (AFK-1724), never by ticking a copy of them.
const nudged = vi.hoisted(() => [] as string[]);
vi.mock("../clock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clock")>()),
  nudgeClock: (name: string) => nudged.push(name),
}));

const { calledByCommand, viaCommand } = await import("../call-via");
const { confirmDelivery, contextFor, evaluateDelivery, resumeInterruptedDeliveries, withdrawDelivery } = await import("./deliver");
const { changeSetDigest } = await import("./change-set");
const { hashOf } = await import("./config");
const { terraformTarget } = await import("./terraform");
const { queueRunOutsideAfk, resetTfcStub, runsOn } = await import("./tfc-stub");
const { holds } = await import("../target-holds");
const { NeverRan } = await import("./types");
const { db, policy, TF, world, GIT_HEAVY_BOUND, DO, OPS, until, parkingCard } = await import("./delivery-testing");

beforeEach(() => {
  resetTfcStub();
  nudged.length = 0;
});

describe("a delivery to a Terraform Cloud target", () => {
  it("evaluates a run with auto-apply off, applies exactly that run on the confirming call, and records it", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do, ops_manager");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(d.state).toBe("evaluated");
    expect(d.version).toBe(w.first);
    expect(d.changes).toEqual([{ adapter: "terraform", what: "aws_s3_bucket.logs", where: `acme/aws-${w.product.slug}`, from: null, to: "create" }]);
    expect(d.changeText).toBe(`[terraform] aws_s3_bucket.logs in acme/aws-${w.product.slug}: + create`);
    expect(d.pins.run).toMatch(/^run-/);

    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("delivered");
    expect(out.delivery.judgement).toContain("deliver: aws by do, ops_manager");
    expect(out.delivery.output).toContain(`${d.pins.run} applied`);
    expect((await db.lastDelivered(w.product.id, "aws"))?.id).toBe(d.id);
    // Its waits are met now, by the sweeps' own clocks.
    expect(nudged).toEqual(["park sweep", "await sweep"]);

    // Delivered again at the same version, the plan changes nothing.
    const again = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(again.changes).toEqual([]);
    expect(again.changeText).toMatch(/no change/);
    // And confirmed, it is delivered with nothing applied (AFK-1201).
    const noop = await confirmDelivery(w.product, again.id, { changeSet: again.changeText, what: "nothing" }, DO, undefined, { world: world2 });
    expect(noop.state).toBe("delivered");
    expect(noop.delivery.output).toContain("nothing is applied");
    expect((await db.lastDelivered(w.product.id, "aws"))?.id).toBe(again.id);

    // An update reads as one, with what it changes.
    w.land(TF("afk-logs-2"));
    const update = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    expect(update.changes[0]).toMatchObject({ what: "aws_s3_bucket.logs", from: "exists", to: "update", detail: ["changes bucket"] });
  }, GIT_HEAVY_BOUND);

  it("writes the workspace's variables in a delivery that plans nothing, which ends superseded by the plan on them (AFK-9174)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const secret = path.join(sandbox.home, `tfc-config-${w.product.slug}`);
    const target = (await db.getDeliveryTarget(w.product.id, "aws"))!;
    await db.putDeliveryTarget(w.product.id, "aws", { ...(target.spec as TerraformTargetSpec), config: { source: secret } });
    const where = `aws-${w.product.slug} variables`;
    const unplanned = `[terraform] plan in acme/aws-${w.product.slug}: not planned → evaluated again once these variables are written`;
    const confirm = (d: { id: string; changeText: string }) => confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, DO, undefined, { world: world2 });
    /** A delivery that writes variables: superseded, never delivered, by a fresh evaluation planned on them. */
    const writes = async (changeText: string) => {
      const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
      expect(d.pins).toEqual({ variables: "1" });
      expect(d.changeText).toBe(changeText);
      const out = await confirm(d);
      expect(out.state).toBe("drifted");
      if (out.state !== "drifted") throw new Error("unreachable");
      expect(out.delivery.state).toBe("superseded");
      expect(out.delivery.output).toMatch(/wrote 1 variable\(s\) on aws-\S+, and planned nothing/);
      return out.fresh;
    };

    // A key new to the secret, which the root's only resource needs: a plan on today's workspace would end errored.
    writeFileSync(secret, JSON.stringify({ bucket: "afk-logs-1" }));
    w.land(`resource "aws_s3_bucket" "logs" {\n  bucket = var.bucket\n}\n`);
    const planned = await writes(`[config] bucket in ${where}: + ${hashOf("afk-logs-1")}\n${unplanned}`);
    expect(await db.lastDelivered(w.product.id, "aws")).toBeNull();
    // The fresh evaluation plans on it, its change set the plan alone.
    expect(planned.changes).toEqual([{ adapter: "terraform", what: "aws_s3_bucket.logs", where: `acme/aws-${w.product.slug}`, from: null, to: "create" }]);
    const applied = await confirm(planned);
    expect(applied.state).toBe("delivered");
    expect(applied.delivery.output).toContain(`${planned.pins.run} applied`);

    // A rotated value: the plan that applies it is made once it is written.
    writeFileSync(secret, JSON.stringify({ bucket: "afk-logs-2" }));
    const rotated = await writes(`[config] bucket in ${where}: ${hashOf("afk-logs-1")} → ${hashOf("afk-logs-2")}\n${unplanned}`);
    expect(rotated.changes[0]).toMatchObject({ what: "aws_s3_bucket.logs", to: "update", detail: ["changes bucket"] });
    expect((await confirm(rotated)).state).toBe("delivered");

    // A key the secret no longer holds is deleted first, and the plan after it errors on the root that still needs it.
    writeFileSync(secret, JSON.stringify({}));
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(d.changeText).toBe(`[config] bucket in ${where}: - ${hashOf("afk-logs-2")}\n${unplanned}`);
    await expect(confirm(d)).rejects.toThrow(/ended errored rather than planned/);
    expect((await db.getDelivery(d.id))?.state).toBe("superseded");
  }, GIT_HEAVY_BOUND);

  it("evaluates a variables-first delivery again where its secret changed before the confirming call (AFK-9174)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const secret = path.join(sandbox.home, `tfc-config-${w.product.slug}`);
    writeFileSync(secret, JSON.stringify({ token: "one" }));
    const target = (await db.getDeliveryTarget(w.product.id, "aws"))!;
    await db.putDeliveryTarget(w.product.id, "aws", { ...(target.spec as TerraformTargetSpec), config: { source: secret } });
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(d.pins).toEqual({ variables: "1" });
    writeFileSync(secret, JSON.stringify({ token: "two" }));
    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the token" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("drifted");
    if (out.state !== "drifted") throw new Error("unreachable");
    expect(out.fresh.changes[0]).toMatchObject({ adapter: "config", what: "token", to: hashOf("two") });
    expect(out.fresh.pins).toEqual({ variables: "1" });
  }, GIT_HEAVY_BOUND);

  it("shows an import-only plan as an import line and applies it, so the resource reaches the state (AFK-9216)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const first = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    await confirmDelivery(w.product, first.id, { changeSet: first.changeText, what: "the logs bucket" }, DO, undefined, { world: world2 });

    // A hand-made bucket adopted with an import block whose attributes match: Terraform plans it as a no-op with `importing`.
    w.land(`${TF("afk-logs")}resource "aws_s3_bucket" "old" {\n  bucket = "hand-made"\n}\nimport {\n  to = aws_s3_bucket.old\n  id = "hand-made"\n}\n`);
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const where = `acme/aws-${w.product.slug}`;
    expect(d.changes).toEqual([
      { adapter: "terraform", what: "aws_s3_bucket.old", where, from: "exists", to: "import", detail: ["imports hand-made; a later destroy of it deletes the real resource"] },
    ]);
    expect(d.changeText).toContain(`[terraform] aws_s3_bucket.old in ${where}: exists → import`);

    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "adopt the hand-made bucket" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("delivered");
    expect(out.delivery.output).toContain(`${d.pins.run} applied`);
    expect(out.delivery.output).not.toContain("nothing is applied");

    // In the state now, so the import block plans nothing more.
    const again = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(again.changes).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("evaluates again, running nothing, when the workspace moved between evaluate and execute", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    queueRunOutsideAfk("acme", `aws-${w.product.slug}`);
    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("drifted");
    expect(out.delivery.state).toBe("superseded");
    if (out.state !== "drifted") throw new Error("unreachable");
    expect(out.fresh.state).toBe("evaluated");
    expect(out.fresh.pins.run).not.toBe(d.pins.run);
    expect(out.fresh.changeText).toBe(d.changeText);
    // The fresh evaluation is what goes; the stale one can't be confirmed.
    await expect(confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "x" }, DO, undefined, { world: world2 })).rejects.toThrow(/superseded/);
    expect((await confirmDelivery(w.product, out.fresh.id, { changeSet: out.fresh.changeText, what: "the logs bucket" }, DO, undefined, { world: world2 })).state).toBe("delivered");
  }, GIT_HEAVY_BOUND);

  it("is refused where the policy doesn't name the target with the session's job, or the change set carried back isn't the one evaluated", async () => {
    const w = await world();
    await expect(evaluateDelivery(w.product, "aws", "main", DO, policy("deliver: aws by ops_manager"))).rejects.toThrow(/lets ops_manager deliver to aws, and this session is do/);
    await expect(evaluateDelivery(w.product, "aws", "main", DO, policy("soak: 1d"))).rejects.toThrow(/names no `deliver: aws by …` line/);
    await expect(evaluateDelivery(w.product, "aws", "main", DO, policy("deliver: aws by do", false))).rejects.toThrow(/not accepted/);

    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const out = await confirmDelivery(w.product, d.id, { changeSet: "[terraform] something else", what: "x" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("refused");
    expect(out.delivery.judgement).toMatch(/not the one evaluated/);
  });

  it("waits on the user's card where the policy reserves the target, runs nothing on No, and exactly the change set on yes", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const cards: unknown[] = [];
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const no = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, async (card) => (cards.push(card), { approved: false, reason: "not today" }), { world: world2 });
    expect(no.state).toBe("declined");
    expect(no.delivery.judgement).toBe("the user declined: not today");
    expect(cards[0]).toMatchObject({ kind: "delivery", target: "aws", changeSet: d.changeText, what: "the bucket" });

    const d2 = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const yes = await confirmDelivery(w.product, d2.id, { changeSet: d2.changeText, what: "the bucket" }, OPS, async () => ({ approved: true, by: { id: "p-ada", name: "Ada Okafor" } }), { world: world2 });
    expect(yes.state).toBe("delivered");
    expect(yes.delivery.judgement).toMatch(/accepted this change set on its card/);
    // Who said yes is recorded beside when (AFK-9669), so History can name them.
    expect(yes.delivery.acceptedBy).toEqual({ id: "p-ada", name: "Ada Okafor" });
    expect(yes.delivery.acceptedAt).toBeTruthy();
    // Without a card to raise, a reserved target is refused.
    w.land(TF("afk-logs-3"));
    const d3 = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    expect((await confirmDelivery(w.product, d3.id, { changeSet: d3.changeText, what: "x" }, OPS, undefined, { world: world2 })).state).toBe("refused");
  }, GIT_HEAVY_BOUND);

  /* AFK-7504: a call through afk-tool runs in a shell call, which can't hold 20 minutes. */
  it("hands a call through afk-tool back running at the command's hold, and the same call again takes the delivery as it stands, running it once", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    // The yes comes long after the call: the card stands in for any work that outlasts a shell call.
    let yes: (v: { approved: true }) => void = () => {};
    const cards: unknown[] = [];
    // Read as each runs (F1 of AFK-7504's Verify): the card is the call's own step, the queued work never is.
    const marks: [string, boolean][] = [];
    const approve = async (card: unknown) => (cards.push(card), marks.push(["card", calledByCommand()]), await new Promise<{ approved: true }>((r) => (yes = r)));
    const onStep = (step: string) => void marks.push([step, calledByCommand()]);
    process.env.AFK_COMMAND_HOLD_MS = "200";
    try {
      const first = await viaCommand(() => confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, approve, { world: world2, onStep }));
      expect(first.state).toBe("running");
      expect(marks).toContainEqual(["judging the confirming call", true]);
      expect(marks).toContainEqual(["reading aws as it stands", false]);
      expect(marks).toContainEqual(["card", true]);
      const again = viaCommand(() => confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, approve, { world: world2 }));
      yes({ approved: true });
      expect((await again).state).toBe("delivered");
      expect(cards).toHaveLength(1);
      expect((await db.getDelivery(d.id))!.output).toContain(`${d.pins.run} applied`);
      expect((await db.listDeliveries(w.product.id, { target: "aws", limit: 10 })).filter((x) => x.state === "delivered")).toHaveLength(1);
    } finally {
      delete process.env.AFK_COMMAND_HOLD_MS;
    }
  }, GIT_HEAVY_BOUND);

  it("names on the card what watches a target the policy serves, says nothing watches it, or says nothing for one that serves nobody (AFK-2879)", async () => {
    const w = await world();
    const cards: Record<string, unknown>[] = [];
    const no = async (card: unknown) => (cards.push(card as Record<string, unknown>), { approved: false });
    const card = async (block: string) => {
      const world2 = policy(block);
      const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
      await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, no, { world: world2 });
      return cards.at(-1)!;
    };
    expect(await card("deliver: aws by ops_manager, ask")).not.toHaveProperty("watched");
    expect((await card("deliver: aws by ops_manager, ask\nserves: aws")).watched).toEqual([]);
    await db.upsertAlertSource({ productId: w.product.id, kind: "grafana", label: "Checkout rules", place: "aws" });
    await db.upsertAlertSource({ productId: w.product.id, kind: "uptimerobot", label: "Switched off", place: "aws", enabled: false });
    await db.upsertAlertSource({ productId: w.product.id, kind: "healthchecks", label: "Elsewhere", place: "stg" });
    await db.upsertAlertSource({ productId: w.product.id, kind: "place_down", label: "afk's probe" });
    expect((await card("deliver: aws by ops_manager, ask\nserves: aws\nprobe: aws https://aws.example.com/health")).watched).toEqual([
      "afk's probe · aws.example.com/health",
      "Grafana · Checkout rules",
    ]);
  }, GIT_HEAVY_BOUND);

  it("hands back interrupted where nothing of an accepted delivery ran, and its retry goes as accepted with no card (AFK-8886)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const cards: unknown[] = [];
    const approve = async (card: unknown) => (cards.push(card), { approved: true });
    const first = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const execute = vi.spyOn(terraformTarget, "execute").mockRejectedValueOnce(new NeverRan("no Mac took the archive job job-1 within 90 minutes, so nothing ran; deliver again"));
    try {
      const out = await confirmDelivery(w.product, first.id, { changeSet: first.changeText, what: "the bucket" }, OPS, approve, { world: world2 });
      expect(out.state).toBe("interrupted");
      expect(out.delivery.output).toMatch(/✗ no Mac took the archive job job-1 within 90 minutes, so nothing ran; deliver again$/);
      expect(cards).toHaveLength(1);
    } finally {
      execute.mockRestore();
    }
    const retry = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const went = await confirmDelivery(w.product, retry.id, { changeSet: retry.changeText, what: "the bucket, again" }, OPS, approve, { world: world2 });
    expect(went.state).toBe("delivered");
    expect(cards).toHaveLength(1);
    expect(went.delivery.judgement).toContain(`a retry of exactly the change set the user accepted on delivery ${first.id}'s card, which ended interrupted, so it needed no card again`);
  }, GIT_HEAVY_BOUND);

  it("asks nothing new of the user: a retry of an accepted change set that failed, and a change set with nothing in it, go without a card (AFK-3125)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const cards: unknown[] = [];
    const approve = async (card: unknown) => (cards.push(card), { approved: true });
    // The user accepted this change set on its card, and its apply then failed: nothing reached the target.
    const first = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    await db.updateDelivery(first.id, {
      state: "failed",
      judgement: "afk's accepted Ops policy: `deliver: aws by ops_manager, ask`, for a ops_manager session; reserved to the user, who accepted this change set on its card",
      acceptedAt: new Date().toISOString(),
      confirmedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    const retry = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    expect(retry.changeText).toBe(first.changeText);
    const went = await confirmDelivery(w.product, retry.id, { changeSet: retry.changeText, what: "the bucket, again" }, OPS, approve, { world: world2 });
    expect(went.state).toBe("delivered");
    expect(cards).toHaveLength(0);
    expect(went.delivery.judgement).toContain(`a retry of exactly the change set the user accepted on delivery ${first.id}'s card, which ended failed, so it needed no card again`);

    // The target runs main now, so main again changes nothing, and is recorded with no card.
    const none = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    expect(none.changes).toEqual([]);
    const recorded = await confirmDelivery(w.product, none.id, { changeSet: none.changeText, what: "nothing" }, OPS, approve, { world: world2 });
    expect(recorded.state).toBe("delivered");
    expect(recorded.delivery.judgement).toMatch(/nothing changes, so it was recorded with nothing executed and needed no card$/);
    expect(recorded.delivery.output).toMatch(/nothing was executed/);
    // Recording is a confirm too, so the session that made it is named (AFK-9220).
    expect(recorded.delivery.confirmedBy).toBe(OPS.sessionId);
    expect(cards).toHaveLength(0);

    // A new change set is the user's again.
    w.land(TF("afk-logs-2"));
    const next = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    expect((await confirmDelivery(w.product, next.id, { changeSet: next.changeText, what: "a new bucket" }, OPS, approve, { world: world2 })).state).toBe("delivered");
    expect(cards).toHaveLength(1);
  }, GIT_HEAVY_BOUND);

  it("under ask-destructive, delivers a change set with nothing destructive on its own, and puts one that deletes on the user's card (AFK-906)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do, ask-destructive");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect((await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, DO, undefined, { world: world2 })).state).toBe("delivered");

    w.land("# nothing\n");
    const gone = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(gone.changes[0]).toMatchObject({ what: "aws_s3_bucket.logs", to: null, destructive: true });
    const refused = await confirmDelivery(w.product, gone.id, { changeSet: gone.changeText, what: "drop the bucket" }, DO, undefined, { world: world2 });
    expect(refused.state).toBe("refused");
    expect(refused.delivery.judgement).toMatch(/destructive, so it is the user's/);

    const again = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const cards: unknown[] = [];
    const yes = await confirmDelivery(w.product, again.id, { changeSet: again.changeText, what: "drop the bucket" }, DO, async (card) => (cards.push(card), { approved: true }), { world: world2 });
    expect(yes.state).toBe("delivered");
    expect(cards).toHaveLength(1);
    // The card names what it destroys (AFK-8360).
    expect(cards[0]).toMatchObject({ destructive: [expect.stringMatching(/^aws_s3_bucket\.logs in .+ is destructive$/)] });
    expect(yes.delivery.judgement).toMatch(/aws_s3_bucket\.logs is destructive, so it was the user's, who accepted this change set on its card/);
  }, GIT_HEAVY_BOUND);

  it("runs nothing where the card was stored for a user not in the turn, and leaves the delivery to be confirmed again (AFK-891)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const stored = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, async () => ({ approved: false, stored: "{\"stored\":true}" }), { world: world2 });
    expect(stored).toMatchObject({ state: "stored", note: "{\"stored\":true}" });
    expect((await db.getDelivery(d.id))!).toMatchObject({ state: "evaluated", confirmedBy: null });
    // The identical confirming call after an Accept goes through, from whichever session of the role heard it, which it records (AFK-9220).
    const yes = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, { sessionId: "sess-ops-2", job: "ops_manager" }, async () => ({ approved: true }), { world: world2 });
    expect(yes.state).toBe("delivered");
    expect(yes.delivery).toMatchObject({ sessionId: "sess-ops", confirmedBy: "sess-ops-2" });
  });

  it("spends a stored card's Accept as the delivery goes running, and puts it back where the call drifts or fails first (AFK-2452)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const acts: string[] = [];
    const held = (): HeldAccept => ({
      spendWith: async (write) => {
        acts.push("spent");
        const out = await write();
        acts.push(`then ${(await db.getDelivery(d.id))!.state}`);
        return out;
      },
      void: async () => void acts.push("voided"),
      release: async () => void acts.push("released"),
    });
    const yes = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, async () => ({ approved: true, held: held() }), { world: world2 });
    expect(yes.state).toBe("delivered");
    // Spent in the write that moved it to running, and released after: a no-op once spent.
    expect(acts).toEqual(["spent", "then running", "released"]);
  });

  it("runs a delivery once where two identical confirming calls race on one Accept, and neither stores a card (AFK-2452)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    let asked = 0;
    const approve = async () => {
      asked++;
      return { approved: true };
    };
    const carried = { changeSet: d.changeText, what: "the bucket" };
    const [a, b] = await Promise.all([
      confirmDelivery(w.product, d.id, carried, OPS, approve, { world: world2 }),
      confirmDelivery(w.product, d.id, carried, OPS, approve, { world: world2 }),
    ]);
    // The second waited in the target's queue and read the first's outcome, with no card and nothing run again.
    expect(asked).toBe(1);
    expect([a.state, b.state]).toEqual(["delivered", "delivered"]);
    expect(b.delivery.id).toBe(d.id);
    expect((await db.listDeliveries(w.product.id, { target: "aws" })).filter((x) => x.state === "superseded")).toEqual([]);
  });

  it("answers a session's confirming call posted again to a new leader with the delivery as it stands, running then delivered, and runs it once (AFK-9185)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const carried = { changeSet: d.changeText, what: "the bucket" };
    // The first post's apply holds until let go, as a hub install runs on while its leader is replaced.
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const original = terraformTarget.execute.bind(terraformTarget);
    const execute = vi.spyOn(terraformTarget, "execute").mockImplementation(async (...args) => {
      await gate;
      return original(...args);
    });
    try {
      const first = confirmDelivery(w.product, d.id, carried, OPS, undefined, { world: world2 });
      await until(async () => (await db.getDelivery(d.id))?.state === "running");
      const record = (await db.getDelivery(d.id))!;
      expect(record).toMatchObject({ what: "the bucket", confirmedBy: "sess-ops" });

      // The same call again, with the change set as text and as its digest: the delivery as it stands, nothing run.
      const again = await confirmDelivery(w.product, d.id, carried, OPS, undefined, { world: world2 });
      expect(again.state).toBe("running");
      expect(again.delivery.id).toBe(d.id);
      const digest = await confirmDelivery(w.product, d.id, { ...carried, changeSet: changeSetDigest(d.changeText) }, OPS, undefined, { world: world2 });
      expect(digest.state).toBe("running");

      go();
      expect((await first).state).toBe("delivered");
      const later = await confirmDelivery(w.product, d.id, carried, OPS, undefined, { world: world2 });
      expect(later.state).toBe("delivered");
      expect(execute).toHaveBeenCalledTimes(1);
      // The repeats change nothing of the record the first call wrote.
      expect(later.delivery).toMatchObject({ what: record.what, confirmedAt: record.confirmedAt, confirmedBy: record.confirmedBy, acceptedBy: record.acceptedBy });
    } finally {
      execute.mockRestore();
    }
  });

  it("answers a session's call posted again after a restart's resume with the state the resume left, and keeps the error for any other call (AFK-9185)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const carried = { changeSet: d.changeText, what: "the bucket" };
    // Running when its leader went: a Terraform Cloud target isn't executed twice, so the new leader interrupts it.
    await db.updateDelivery(d.id, { state: "running", what: "the bucket", judgement: "accepted", confirmedAt: new Date().toISOString(), confirmedBy: "sess-ops" });
    await (await resumeInterruptedDeliveries(world2)).settled;
    const out = await confirmDelivery(w.product, d.id, carried, OPS, undefined, { world: world2 });
    expect(out.state).toBe("interrupted");
    expect(out.delivery.output).toMatch(/afk restarted during this delivery, and it wasn't resumed/);

    const stale = `delivery ${d.id} is interrupted, not waiting on a confirming call; deliver again to evaluate afresh`;
    // Another change set, or a call with no session (afk's promotion, its rollback, Install now), keeps the error.
    await expect(confirmDelivery(w.product, d.id, { ...carried, changeSet: "[terraform] something else" }, OPS, undefined, { world: world2 })).rejects.toThrow(stale);
    await expect(confirmDelivery(w.product, d.id, carried, { sessionId: null, job: null }, undefined, { world: world2 })).rejects.toThrow(stale);
    // So does a superseded delivery, which no call took on.
    await db.updateDelivery(d.id, { state: "superseded" });
    await expect(confirmDelivery(w.product, d.id, carried, OPS, undefined, { world: world2 })).rejects.toThrow(`delivery ${d.id} is superseded, not waiting on a confirming call`);
  });

  it("lets a person's press confirm while a live card on the same delivery waits, and hands that call the delivery as it stands, its card dropped (AFK-7403)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const live = parkingCard();
    const carried = { changeSet: d.changeText, what: "the bucket" };
    const waiting = confirmDelivery(w.product, d.id, carried, OPS, live.approve, { world: world2 });
    await until(live.parked);
    // The card holds the target as a stored one does, off the queue.
    expect((await holds(w.product, "aws")).find((h) => h.why === "card")?.says).toMatch(/waits on the user's card, live in its asker's conversation/);
    // A session's second call joins it rather than raising another.
    const again = confirmDelivery(w.product, d.id, carried, OPS, live.approve, { world: world2 });
    const press = await confirmDelivery(w.product, d.id, carried, { sessionId: null, job: null, person: "Ada Okafor", personId: "p-ada" }, async () => ({ approved: true }), { world: world2 });
    expect(press.state).toBe("delivered");
    // The press is the person's sign-off, recorded as who accepted it (AFK-9669).
    expect(press.delivery.acceptedBy).toEqual({ id: "p-ada", name: "Ada Okafor" });
    // Each hands back the press's delivery as it stood once the card dropped: running, or delivered by then.
    for (const o of await Promise.all([waiting, again])) {
      expect(["running", "delivered"]).toContain(o.state);
      expect(o.delivery.id).toBe(d.id);
    }
    expect(live.dropped()).toBe(true);
    expect(live.cards).toHaveLength(1);
    // The dropped card's No is no Decline: the press's record stands.
    expect((await db.getDelivery(d.id))!).toMatchObject({ state: "delivered", what: "the bucket" });
    expect((await db.getDelivery(d.id))!.judgement).not.toMatch(/declined/);
    expect((await db.listDeliveries(w.product.id, { target: "aws", limit: 10 })).filter((x) => x.state === "delivered")).toHaveLength(1);
    expect(await holds(w.product, "aws")).toEqual([]);
  });

  it("runs a live card's yes at its call's turn in the queue again, after the drift check (AFK-7403)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const live = parkingCard();
    const waiting = confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, live.approve, { world: world2 });
    await until(live.parked);
    // Off the queue, a delivery queued behind it would go meanwhile: the queue is free.
    const queues = (globalThis as unknown as { __afkDeliveryQueues: Map<string, Promise<unknown>> }).__afkDeliveryQueues;
    await queues.get(`${w.product.id}/aws`);
    live.answer({ approved: true });
    const out = await waiting;
    expect(out.state).toBe("delivered");
    expect(out.delivery.judgement).toMatch(/accepted this change set on its card/);
  });

  it("hands a live card's No back at once, without waiting for its target's queue again (AFK-7403)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const live = parkingCard();
    const waiting = confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, live.approve, { world: world2 });
    await until(live.parked);
    // Another delivery takes the target's queue while the card waits off it, and holds it past the No.
    const queues = (globalThis as unknown as { __afkDeliveryQueues: Map<string, Promise<unknown>> }).__afkDeliveryQueues;
    let letGo!: () => void;
    queues.set(`${w.product.id}/aws`, new Promise<void>((r) => (letGo = r)));
    try {
      live.answer({ approved: false, reason: "not today" });
      const out = await waiting;
      expect(out.state).toBe("declined");
      expect(out.delivery.judgement).toBe("the user declined: not today");
    } finally {
      letGo();
    }
  });

  it("tells the press's panel what its call waits behind in the target's queue (AFK-7403)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const queues = (globalThis as unknown as { __afkDeliveryQueues: Map<string, Promise<unknown>> }).__afkDeliveryQueues;
    let letGo!: () => void;
    queues.set(`${w.product.id}/aws`, new Promise<void>((r) => (letGo = r)));
    const steps: string[] = [];
    const confirming = confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, DO, undefined, { world: world2, onStep: (s) => void steps.push(s) });
    await until(() => steps.includes("in line behind any other delivery to aws"));
    expect(steps.at(-1)).toBe("in line behind any other delivery to aws");
    letGo();
    expect((await confirming).state).toBe("delivered");
    expect(steps).toContain("reading aws as it stands");
  });

  it("refuses a session's delivery when the kill switch is thrown while it waits in its target's queue (AFK-2037, AFK-2038)", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    // Another delivery holds the target's queue until it is let go.
    const queues = (globalThis as unknown as { __afkDeliveryQueues: Map<string, Promise<unknown>> }).__afkDeliveryQueues;
    let letGo!: () => void;
    queues.set(`${w.product.id}/aws`, new Promise<void>((r) => (letGo = r)));
    const confirming = confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, DO, undefined, { world: world2 });
    await new Promise((r) => setTimeout(r, 200));
    await db.recordKillSwitchAct({ act: "engage", person: null, personName: "Ada Okafor", why: "a leaked key" });
    try {
      letGo();
      const out = await confirming;
      expect(out.state).toBe("refused");
      expect(out.delivery.judgement).toMatch(/^A delivery is refused while the kill switch is engaged \(Ada Okafor: a leaked key\)\. An Admin/);
      expect(await db.lastDelivered(w.product.id, "aws")).toBeNull();
    } finally {
      await db.recordKillSwitchAct({ act: "release", person: null, personName: "Ada Okafor", why: "test over" });
    }
  });

  it("records an evaluation that fails, with what it said, and says so in the error", async () => {
    const w = await world();
    await db.putDeliveryTarget(w.product.id, "aws", { ...(await db.getDeliveryTarget(w.product.id, "aws"))!.spec, credential: path.join(sandbox.home, "no-such-token") } as TerraformTargetSpec);
    await expect(evaluateDelivery(w.product, "aws", "main", DO, policy("deliver: aws by do"))).rejects.toThrow(/evaluating aws at [0-9a-f]{7} failed \(delivery .+\): the delivery credential .* can't be read/);
    const [failed] = await db.listDeliveries(w.product.id, { target: "aws" });
    expect(failed.state).toBe("failed");
    expect(failed.output).toMatch(/✗ the delivery credential/);
  });

  it("only delivers a commit on main", async () => {
    const w = await world();
    const repo = w.product.repos[0];
    // A commit on a branch of the mirror's, off main: the checkout's main stays where it was.
    const side = writeCommit(path.join(repo.localPath, ".git"), { files: { "aws/other.tf": TF("x") }, message: "side\n", parent: w.first });
    writeFileSync(path.join(w.bare, "refs", "heads", "side"), `${side}\n`);
    await expect(evaluateDelivery(w.product, "aws", side, DO, policy("deliver: aws by do"))).rejects.toThrow(/not on infra's main/);
  }, GIT_HEAVY_BOUND);
});

/**
 * Terraform Cloud runs a workspace's runs one at a time, and a normal run waiting for confirmation holds every run
 * behind it with no timeout (AFK-9317): the stub keeps that queue, so each way a delivery ends without applying its run
 * is held to leaving none of its own waiting, with a line in its output naming the run it discarded.
 */
describe("a Terraform Cloud delivery that never applies its run (AFK-9317)", () => {
  const statusOf = (w: { product: { slug: string } }, id: string) => runsOn("acme", `aws-${w.product.slug}`).find((r) => r.id === id)?.status;
  const waiting = (w: { product: { slug: string } }) => runsOn("acme", `aws-${w.product.slug}`).filter((r) => r.status === "planned" || r.status === "pending");

  it("is held in the stub as Terraform Cloud holds it: a run behind a planned one waits pending, and plans once that one is discarded", async () => {
    const w = await world();
    const ws = `aws-${w.product.slug}`;
    const head = queueRunOutsideAfk("acme", ws, { status: "planned" });
    const behind = queueRunOutsideAfk("acme", ws, { status: "pending" });
    expect(runsOn("acme", ws).map((r) => r.status)).toEqual(["planned", "pending"]);
    const { tfcStubFetch } = await import("./tfc-stub");
    const auth = { headers: { Authorization: "Bearer a-tfc-token" } };
    expect((await tfcStubFetch(`stub://tfc/api/v2/runs/${head}/actions/discard`, { ...auth, method: "POST" })).status).toBe(202);
    expect(statusOf(w, behind)).toBe("planned_and_finished");
  });

  it("discards the run of an evaluation left unconfirmed when the target is evaluated again, and says so on the new one", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const first = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    w.land(TF("afk-logs-2"));
    const second = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    expect(statusOf(w, first.pins.run)).toBe("discarded");
    expect(statusOf(w, second.pins.run)).toBe("planned");
    expect(second.output).toContain(`discarded ${first.pins.run} (planned) on acme/aws-${w.product.slug}, not applied`);
    expect((await db.getDelivery(first.id))!.state).toBe("superseded");
    const out = await confirmDelivery(w.product, second.id, { changeSet: second.changeText, what: "the bucket" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("delivered");
    // The line stays at the head of the output the delivery ran with.
    expect(out.delivery.output).toContain(`discarded ${first.pins.run}`);
    expect(waiting(w)).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("discards its run where the target moved under the confirming call, which evaluates afresh", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    queueRunOutsideAfk("acme", `aws-${w.product.slug}`);
    const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, DO, undefined, { world: world2 });
    if (out.state !== "drifted") throw new Error(`expected drifted, got ${out.state}`);
    expect(statusOf(w, d.pins.run)).toBe("discarded");
    expect(out.fresh.output).toContain(`discarded ${d.pins.run}`);
    expect(waiting(w).map((r) => r.id)).toEqual([out.fresh.pins.run]);
  }, GIT_HEAVY_BOUND);

  it("discards its run where the user declines the card", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by ops_manager, ask");
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, world2);
    const no = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the bucket" }, OPS, async () => ({ approved: false, reason: "not today" }), { world: world2 });
    expect(no.state).toBe("declined");
    expect(statusOf(w, d.pins.run)).toBe("discarded");
    expect(no.delivery.output).toContain(`discarded ${d.pins.run} (planned)`);
    expect(waiting(w)).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("discards its run where a second session of the asking role withdraws the evaluation (AFK-12493)", async () => {
    const w = await world();
    const d = await evaluateDelivery(w.product, "aws", "main", OPS, policy("deliver: aws by ops_manager"));
    expect(statusOf(w, d.pins.run)).toBe("planned");
    const out = await withdrawDelivery(w.product, d.id, { sessionId: "sess-ops-later", job: "ops_manager" }, { why: "the secret behind it is malformed" });
    expect([out.state, out.judgement]).toEqual(["withdrawn", "withdrawn by ops_manager session sess-ops-later: the secret behind it is malformed"]);
    expect(out.output).toContain(`discarded ${d.pins.run} (planned) on acme/aws-${w.product.slug}, not applied`);
    expect([statusOf(w, d.pins.run), waiting(w)]).toEqual(["discarded", []]);
  }, GIT_HEAVY_BOUND);

  it("discards its run where the confirming call is refused", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const out = await confirmDelivery(w.product, d.id, { changeSet: "[terraform] something else", what: "x" }, DO, undefined, { world: world2 });
    expect(out.state).toBe("refused");
    expect(statusOf(w, d.pins.run)).toBe("discarded");
    expect(out.delivery.output).toContain(`discarded ${d.pins.run}`);
  }, GIT_HEAVY_BOUND);

  it("discards its run where an empty change set is recorded with nothing executed while the plan still waits, as one changing only outputs does", async () => {
    const w = await world();
    // Reserved to the user's card, which an empty change set doesn't need (AFK-3125): recorded, its execute never run.
    const world2 = policy("deliver: aws by do, ask");
    // No line reads what the plan changes, as for outputs: the change set is empty while the run waits for confirmation.
    const real = terraformTarget.evaluate.bind(terraformTarget);
    const evaluate = vi.spyOn(terraformTarget, "evaluate").mockImplementation(async (ctx, recheck) => ({ ...(await real(ctx, recheck)), items: [] }));
    try {
      const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
      expect(d.changes).toEqual([]);
      expect(statusOf(w, d.pins.run)).toBe("planned");
      const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "nothing" }, DO, undefined, { world: world2 });
      expect(out.state).toBe("delivered");
      expect(out.delivery.output).toContain("nothing was executed");
      expect(out.delivery.output).toContain(`discarded ${d.pins.run}`);
      expect(statusOf(w, d.pins.run)).toBe("discarded");
    } finally {
      evaluate.mockRestore();
    }
  }, GIT_HEAVY_BOUND);

  it("discards its run where execute applies nothing: no plan line, or variables beside a plan made before them", async () => {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const target = (await db.getDeliveryTarget(w.product.id, "aws"))!;
    const d = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const log: string[] = [];
    await terraformTarget.execute(await contextFor(w.product, target, d.version, log), { items: [], pins: d.pins });
    expect(statusOf(w, d.pins.run)).toBe("discarded");
    expect(log).toContain(`discarded ${d.pins.run} (planned) on acme/aws-${w.product.slug}, not applied`);

    const d2 = await evaluateDelivery(w.product, "aws", "main", DO, world2);
    const config = { adapter: "config" as const, what: "TOKEN", where: "variables", from: null, to: "sha256:00" };
    await expect(terraformTarget.execute(await contextFor(w.product, target, d2.version, []), { items: [config, ...d2.changes], pins: d2.pins })).rejects.toThrow(/before AFK-9174/);
    expect(statusOf(w, d2.pins.run)).toBe("discarded");
  }, GIT_HEAVY_BOUND);

  it("discards a run afk queued and never recorded, and refuses at once, naming it, where someone else's run waits for confirmation", async () => {
    const w = await world();
    const ws = `aws-${w.product.slug}`;
    const theirs = queueRunOutsideAfk("acme", ws, { status: "planned" });
    // An evaluation whose run was still pending when it gave up, as one queued behind theirs would be.
    const lost = queueRunOutsideAfk("acme", ws, { status: "pending", message: "afk delivery of 1234567 to aws" });
    // Another target's run on the same workspace is not this target's to discard.
    const other = queueRunOutsideAfk("acme", ws, { status: "pending", message: "afk delivery of 1234567 to aws-other" });
    await expect(evaluateDelivery(w.product, "aws", "main", DO, policy("deliver: aws by do"))).rejects.toThrow(new RegExp(`${theirs} on acme/${ws} waits for confirmation, and no afk delivery to aws queued it`));
    expect(statusOf(w, lost)).toBe("discarded");
    expect(statusOf(w, theirs)).toBe("planned");
    expect(statusOf(w, other)).toBe("pending");
    const [failed] = await db.listDeliveries(w.product.id, { target: "aws" });
    expect(failed.output).toContain(`discarded ${lost} (pending)`);
  }, GIT_HEAVY_BOUND);
});
