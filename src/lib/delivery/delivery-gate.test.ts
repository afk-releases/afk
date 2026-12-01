import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KubernetesTargetSpec } from "../domain/releases";

/** Deliveries (AFK-636): a restart during one, a destructive migration's evidence, the gate and the change set's format. */
vi.hoisted(() => {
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

const { deliveryGate, evaluateDelivery, migrationEvidence, onJudgedPath, resumeInterruptedDeliveries } = await import("./deliver");
const { changeSetDigest, changeText, sameChangeSet } = await import("./change-set");
const { configChanges, hashOf } = await import("./config");
const { resetTfcStub } = await import("./tfc-stub");
const { parseOpsSchedule } = await import("../ops-schedule");
const { NeverRan } = await import("./types");
const { db, policy, world, DO } = await import("./delivery-testing");

beforeEach(() => {
  resetTfcStub();
  nudged.length = 0;
});

describe("a delivery afk restarted during (AFK-1273)", () => {
  const item = (what: string, to: string) => ({ adapter: "image" as const, what, where: "the hub's Zot", from: null, to });

  it("is on the judged path only while every change still read is a judged one, to the same end", () => {
    const judged = [item("afk/hub", "sha256:a"), item("afk/runner", "sha256:b")];
    expect(onJudgedPath([], judged)).toBe(true);
    expect(onJudgedPath([{ ...item("afk/runner", "sha256:b"), from: "sha256:old" }], judged)).toBe(true);
    expect(onJudgedPath([item("afk/runner", "sha256:c")], judged)).toBe(false);
    expect(onJudgedPath([item("afk/other", "sha256:b")], judged)).toBe(false);
  });

  /** A delivery the user's card accepted and a previous lifetime was executing, to the stub's target. */
  async function interrupted() {
    const w = await world();
    const world2 = policy("deliver: aws by do");
    const d = await evaluateDelivery(w.product, "aws", w.first, DO, world2);
    await db.updateDelivery(d.id, { state: "running", what: "the logs bucket", judgement: "accepted", confirmedAt: new Date().toISOString(), output: "copied one image" });
    return { ...w, d: (await db.getDelivery(d.id))!, world2 };
  }

  /** An adapter that may run twice, reading `left` as what the target still needs. */
  function resumable(left: (judged: import("../domain/declared-tools").ChangeItem[]) => import("../domain/declared-tools").ChangeItem[]) {
    const executed: unknown[] = [];
    let judged: import("../domain/declared-tools").ChangeItem[] = [];
    return {
      executed,
      seen: (items: import("../domain/declared-tools").ChangeItem[]) => (judged = items),
      adapter: {
        resumable: true,
        async evaluate() {
          return { items: left(judged), pins: {} };
        },
        async execute(_ctx: unknown, e: { items: unknown[] }) {
          executed.push(e.items);
        },
        async verify() {},
      },
    };
  }

  it("resumes where the target moved only toward what was judged, running only what is left", async () => {
    const w = await interrupted();
    const a = resumable((judged) => judged.slice(1));
    a.seen(w.d.changes);
    const out = await resumeInterruptedDeliveries(w.world2, { terraform: a.adapter });
    expect(out).toMatchObject({ resuming: 1, failed: 0 });
    await out.settled;
    const d = (await db.getDelivery(w.d.id))!;
    expect(d.state).toBe("delivered");
    expect(d.judgement).toBe("accepted; resumed after afk restarted during it");
    expect(d.output).toMatch(/had moved only toward what was judged/);
    expect(a.executed).toEqual([w.d.changes.slice(1)]);
  });

  it("lets what the previous lifetime left running settle before reading the target again (AFK-1932)", async () => {
    const w = await interrupted();
    const order: string[] = [];
    const a = resumable(() => []);
    const adapter = {
      ...a.adapter,
      async settle(ctx: { deliveryId?: string }) {
        order.push(`settle ${ctx.deliveryId}`);
      },
      async evaluate() {
        order.push("evaluate");
        return { items: [], pins: {} };
      },
    };
    await (await resumeInterruptedDeliveries(w.world2, { terraform: adapter })).settled;
    expect(order).toEqual([`settle ${w.d.id}`, "evaluate"]);
    expect((await db.getDelivery(w.d.id))!.state).toBe("delivered");
  });

  it("is interrupted where the target reads a change it never judged, saying which", async () => {
    const w = await interrupted();
    const a = resumable(() => [item("someone/else", "sha256:f")]);
    await (await resumeInterruptedDeliveries(w.world2, { terraform: a.adapter })).settled;
    const d = (await db.getDelivery(w.d.id))!;
    expect(d.state).toBe("interrupted");
    expect(d.output).toMatch(/^copied one image\nafk restarted during this delivery, and it wasn't resumed: aws now reads changes this delivery never judged:\n[\s\S]*someone\/else/);
    expect(a.executed).toEqual([]);
  });

  it("ends interrupted, never failed, where its execute says nothing of it ran on the target (AFK-8886)", async () => {
    const w = await interrupted();
    const a = resumable(() => []);
    const adapter = {
      ...a.adapter,
      async execute() {
        throw new NeverRan("no Mac took the archive job job-1 within 90 minutes, so nothing ran; deliver again");
      },
    };
    await (await resumeInterruptedDeliveries(w.world2, { terraform: adapter })).settled;
    expect(await db.getDelivery(w.d.id)).toMatchObject({ state: "interrupted", output: expect.stringMatching(/✗ no Mac took the archive job job-1 within 90 minutes, so nothing ran; deliver again$/) });
  });

  it("is interrupted where the policy no longer lets its job deliver there", async () => {
    const w = await interrupted();
    const a = resumable(() => []);
    await (await resumeInterruptedDeliveries(policy("deliver: aws by ops_manager"), { terraform: a.adapter })).settled;
    expect(await db.getDelivery(w.d.id)).toMatchObject({ state: "interrupted", output: expect.stringMatching(/lets ops_manager deliver to aws/) });
    expect(a.executed).toEqual([]);
  });

  it("interrupts one to a target that isn't executed twice, as before", async () => {
    const w = await interrupted();
    const out = await resumeInterruptedDeliveries(w.world2);
    expect(out.failed).toBeGreaterThanOrEqual(1);
    expect(await db.getDelivery(w.d.id)).toMatchObject({ state: "interrupted", output: expect.stringMatching(/a terraform target isn't executed twice/) });
  });
});

describe("a destructive migration's evidence, from its tools' calls (AFK-991)", () => {
  const k8s: KubernetesTargetSpec = {
    kind: "kubernetes",
    pointer: { repo: "app", branch: "prd" },
    sync: { by: "argocd", app: "app-prd", server: "argocd.example", credential: null },
    registry: null,
    config: null,
    migrations: { command: "tools/ops/migration-class.sh", backup: "backup", rehearsal: "rehearse-restore" },
    health: null,
  };
  const judged = { items: [{ adapter: "migration" as const, what: "0042_drop_slug", where: "prd", from: null, to: "runs", destructive: true, detail: ["ALTER TABLE venue DROP COLUMN slug"] }], pins: {} };
  const schedule = parseOpsSchedule("```ops-schedule\nrehearsal: 7d\n```")!.schedule;

  it("needs a backup in the window and a rehearsal within the policy's period, both passed", async () => {
    const p = await db.createProduct(`evidence ${Math.random().toString(36).slice(2)}`);
    const product = (await db.getProduct(p.id))!;
    const target = { id: "t", productId: p.id, name: "prd", spec: k8s, createdAt: "", updatedAt: "" };
    expect(await migrationEvidence(product, target, judged, schedule)).toMatch(/no `backup` has passed/);
    // Its backup and rehearsal are declared tools (AFK-991): a passing call of each, on this step, is the evidence.
    const run = async (name: string, code: number, step = "prd") => {
      const c = await db.recordToolCall({ productId: p.id, tool: name, step, args: {}, command: [name], sessionId: null, job: "ops_manager", state: "running" });
      await db.finishToolCall(c.id, { state: code === 0 ? "ok" : "failed", exitCode: code, output: "" });
    };
    await run("backup", 0, "stg");
    expect(await migrationEvidence(product, target, judged, schedule)).toMatch(/no `backup` has passed/);
    await run("backup", 1);
    expect(await migrationEvidence(product, target, judged, schedule)).toMatch(/no `backup` has passed/);
    await run("backup", 0);
    expect(await migrationEvidence(product, target, judged, schedule)).toMatch(/no `rehearse-restore` has passed/);
    await run("rehearse-restore", 0);
    expect(await migrationEvidence(product, target, judged, schedule)).toBeNull();
    expect(await migrationEvidence(product, { ...target, spec: { ...k8s, migrations: { ...k8s.migrations!, backup: null } } }, judged, schedule)).toMatch(/names no backup and rehearsal/);
    expect(await migrationEvidence(product, target, { items: [], pins: {} }, schedule)).toBeNull();
  });
});

describe("the gate, read from the policy's block", () => {
  it("parses deliver lines, and refuses what they don't name", () => {
    const s = parseOpsSchedule(
      "```ops-schedule\ndeliver: stg by do, ops_manager\ndeliver: prd by ops_manager, ask\ndeliver: hub by do, ask-destructive\ndeliver: nope\ndeliver: stg by do\ndeliver: both by do, ask, ask-destructive\n```",
    )!;
    expect(s.schedule.deliveries).toEqual([
      { target: "stg", jobs: ["do", "ops_manager"], ask: false, askDestructive: false, text: "stg by do, ops_manager" },
      { target: "prd", jobs: ["ops_manager"], ask: true, askDestructive: false, text: "prd by ops_manager, ask" },
      { target: "hub", jobs: ["do"], ask: false, askDestructive: true, text: "hub by do, ask-destructive" },
    ]);
    expect(s.errors).toHaveLength(3);
    const reading = { status: "accepted" as const, schedule: s.schedule, errors: [] };
    expect(deliveryGate({ name: "P" }, "prd", "ops_manager", reading)).toMatchObject({ ask: true });
    expect(deliveryGate({ name: "P" }, "prd", "do", reading)).toMatch(/lets ops_manager deliver to prd/);
    expect(deliveryGate({ name: "P" }, "dev", "do", reading)).toMatch(/names no `deliver: dev/);
    // A person's press (Install now, AFK-638) is the user's card: only where the line reserves the target, or its destructive deliveries, to them (AFK-9119).
    expect(deliveryGate({ name: "P" }, "prd", null, reading, true)).toMatchObject({ ask: true });
    expect(deliveryGate({ name: "P" }, "stg", null, reading, true)).toMatch(/doesn't reserve stg to the user/);
    expect(deliveryGate({ name: "P" }, "hub", null, reading, true)).toMatchObject({ askDestructive: true });
    expect(deliveryGate({ name: "P" }, "dev", null, reading, true)).toMatch(/names no `deliver: dev/);
  });
});

describe("the change set's one format", () => {
  it("writes each adapter's items as lines, and compares them whitespace aside", () => {
    const text = changeText([
      { adapter: "image", what: "web", where: "127.0.0.1:5050/delivered/fixture-stg/web", from: null, to: `sha256:${"a".repeat(64)}` },
      { adapter: "migration", what: "0042", where: "prd", from: null, to: "runs", destructive: true, detail: ["DROP COLUMN slug"] },
      { adapter: "config", what: "GREETING", where: "Secret fixture-config", from: "sha256:1", to: "sha256:2" },
    ]);
    expect(text).toBe(
      [
        "[image] web in 127.0.0.1:5050/delivered/fixture-stg/web: + sha256:aaaaaaaaaaaa…",
        "[migration] 0042 in prd: + runs  ⚠ destructive",
        "    DROP COLUMN slug",
        "[config] GREETING in Secret fixture-config: sha256:1 → sha256:2",
      ].join("\n"),
    );
    expect(sameChangeSet(text, text.replace(/\n/g, "\n  \n"))).toBe(true);
    expect(sameChangeSet(text, text.replace("sha256:2", "sha256:3"))).toBe(false);
    // A confirming call may carry the digest instead (AFK-2146), whitespace read as the text is.
    const digest = changeSetDigest(text);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(changeSetDigest(text.replace(/\n/g, "\n  \n"))).toBe(digest);
    expect(sameChangeSet(digest, text)).toBe(true);
    expect(sameChangeSet(` ${digest}\n`, text)).toBe(true);
    expect(sameChangeSet(digest, text.replace("sha256:2", "sha256:3"))).toBe(false);
    expect(sameChangeSet(digest.replace(/.$/, (c) => (c === "0" ? "1" : "0")), text)).toBe(false);
    // A digest is never a change set's text, so the stored side is never read as one.
    expect(sameChangeSet(text, digest)).toBe(false);
  });

  it("compares config by name and hash, never by value", () => {
    expect(configChanges({ A: "1", B: "2" }, { A: hashOf("1"), C: hashOf("x") }, "Secret s")).toEqual([
      { adapter: "config", what: "B", where: "Secret s", from: null, to: hashOf("2") },
      { adapter: "config", what: "C", where: "Secret s", from: hashOf("x"), to: null },
    ]);
    expect(configChanges({ A: "1" }, null, "s")[0].from).toBeNull();
    expect(JSON.stringify(configChanges({ A: "the-secret" }, {}, "s"))).not.toContain("the-secret");
  });
});
