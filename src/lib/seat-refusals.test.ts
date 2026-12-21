import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createPlanVerification, setPlanVerificationSession } from "@/lib/store/bound/plan-verifications";
import { createRangeReview, startRangeReviewRow } from "@/lib/store/bound/range-reviews";
import { createSession, setSessionVerifyKind } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, startVerification } from "@/lib/store/bound/verifications";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { SessionJob } from "@/lib/domain/jobs";
import type { Product } from "@/lib/domain/products";
import { productTools } from "@/lib/harness-mcp";
import { JOB_PROFILE } from "@/lib/job-profiles";
import type { Channels } from "@/lib/session-channels";
import { evalTools } from "@/lib/tools/evals";
import { historyTools } from "@/lib/tools/history";
import { HUB_LOG_REFUSAL, hubLogTools, type HubLogToolDeps } from "@/lib/tools/hub-log";
import { CELL_READ_REFUSAL, cellReadTools, type CellReadToolDeps } from "@/lib/tools/cell-read";
import { ownEnvironmentTools, pinnedCopyTools } from "@/lib/tools/land";
import { readSessionTools } from "@/lib/tools/read-session";
import { listExplorationsTools } from "@/lib/tools/explorations-list";
import { spendTools } from "@/lib/tools/spend";
import { READ_READINGS_REFUSAL, readingsTools } from "@/lib/tools/readings";
import { READ_QUEUE_REFUSAL, queueTools } from "@/lib/tools/queue";
import { READ_AFK_DOCS_REFUSAL, afkDocsTools } from "@/lib/tools/afk-docs";
import { stagingClusterTools, stagingReadsTools } from "@/lib/tools/staging-reads";
import { azureReadsTools } from "@/lib/tools/azure-reads";
import { awsSpendTools } from "@/lib/tools/aws-spend";
import type { HarnessTool, TextTool } from "@/lib/harness-tool";

/**
 * A seat is served a tool only where the tool's own call lets that seat
 * through (AFK-2567). Each tool below refuses some seats at call time, from
 * the job, the altitude or whether the product is afk's own; every one of
 * them is called here, on each seat, with input that fails just past that
 * check, and the seat's surface must hold it exactly where the call got past,
 * bar what a job's own surface cuts.
 * A Do, a Verify of each kind (a change's, a plan's and a range's), a role,
 * an exploration and a codebase and a UX pass are each seated on a product
 * that isn't afk, and on afk itself.
 */

const platformSlug = process.env.AFK_HISTORY_PLATFORM;
afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

let n = 0;
const noop = vi.fn() as never;

interface Seated {
  label: string;
  job: SessionJob;
  productId: string;
  sessionId: string;
  surface: HarnessTool[];
}

/** One session of each kind on this product, read from the store as its server would be. */
async function seatsOn(product: Product): Promise<Seated[]> {
  const origin: Channels = { hooks: { answerQuestions: noop, answerStale: noop }, ask: noop, command: noop };
  const out: Seated[] = [];
  const seat = async (label: string, job: SessionJob, sessionId: string, todoId: string | undefined, channels: Channels) =>
    out.push({ label: `${label} on ${product.name}`, job, productId: product.id, sessionId, surface: await productTools(product.id, sessionId, todoId, channels) });

  const todo = await createTodo(product.id, "Gets built", BY_HUMAN);
  const doRow = await createSession("todo", todo.id, "Do", "do");
  await seat("a Do", "do", doRow.id, todo.id, { ...origin, hooks: { answerQuestions: noop, answerStale: noop, finish: noop, speaker: () => null, holdsCard: true } });

  const verifyRow = await createSession("product", product.id, "Verify", "verify");
  const v = await createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId: doRow.id,
    repoName: "app",
    branch: "b",
    headSha: "a".repeat(40),
    patchId: "p".repeat(40),
    messagesId: "m".repeat(64),
    round: 1,
    proof: "ran it",
    disputes: [],
    rulings: [],
  });
  await setSessionVerifyKind(verifyRow.id, "change");
  await startVerification(v.id, verifyRow.id);
  await seat("a Verify", "verify", verifyRow.id, undefined, { hooks: { answerQuestions: noop, answerStale: noop } });
  // A plan's Verify and a range's, seated with the same job and surface as a change's (AFK-6332), each claimed as its start claims it.
  const exploration = await createSession("product", product.id, "Plans it");
  const p = await createPlanVerification({ productId: product.id, explorationSessionId: exploration.id, docId: "d", designId: null, contentKey: "doc:x", round: 1, context: "", rulings: [] });
  const planRow = await createSession("product", product.id, "Verify", "verify");
  await setSessionVerifyKind(planRow.id, "plan");
  await setPlanVerificationSession(p.id, planRow.id);
  await seat("a plan Verify", "verify", planRow.id, undefined, { hooks: { answerQuestions: noop, answerStale: noop } });
  const r = await createRangeReview({ productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "app", from: "a".repeat(40), to: "b".repeat(40), commits: 2 }], askedBy: null });
  const rangeRow = await createSession("product", product.id, "Verify", "verify");
  await setSessionVerifyKind(rangeRow.id, "range");
  await startRangeReviewRow(r.id, rangeRow.id);
  await seat("a range Verify", "verify", rangeRow.id, undefined, { hooks: { answerQuestions: noop, answerStale: noop } });

  for (const job of ["tech_lead", "ops_manager", "ux_manager"] as const satisfies readonly SessionJob[]) {
    await setProductRole(product.id, job, true);
    const row = await createSession("product", product.id, job, job);
    await seat(`the ${job}`, job, row.id, undefined, origin);
  }
  const explorer = await createSession("product", product.id, "An exploration");
  await seat("an exploration", "explore", explorer.id, undefined, origin);
  const pass = await createSession("product", product.id, "A codebase pass", "architecture");
  await seat("a codebase pass", "architecture", pass.id, undefined, origin);
  const uxPass = await createSession("product", product.id, "A UX pass", "ux");
  await seat("a UX pass", "ux", uxPass.id, undefined, origin);
  return out;
}

/** History's target is never reached: a call past the check stops at "not set up". */
const history = (s: Seated) => historyTools(s, { target: () => null, record: async () => {} });
/** The hub log's reads all throw: a call past the check stops at the first. */
const PAST = "past the check";
const hubLogDeps = new Proxy({} as HubLogToolDeps, {
  get: (_t, key) =>
    key === "record" || key === "logRead"
      ? async () => {}
      : () => {
          throw new Error(PAST);
        },
});

/** Each tool a seat's call can refuse: how it is built for a session, the input that fails just past its check, and its refusal's words. */
const CHECKED: { name: string; build: (s: Seated) => HarnessTool[]; input: object; refusal: RegExp }[] = [
  { name: "query_history", build: history, input: { sql: "select 1" }, refusal: /^query_history serves explorations and roles/ },
  { name: "read_session", build: (s) => readSessionTools(s, { fold: async () => ({ seq: 0, items: [] }), record: async () => {} }), input: { session: "AFK-0" }, refusal: /read_session is for explorations and roles/ },
  { name: "list_explorations", build: listExplorationsTools, input: { since: "2026-01-01T00:00:00Z" }, refusal: /^list_explorations serves explorations and roles/ },
  // A window that ends before it starts fails just past the seat's check.
  { name: "read_spend", build: spendTools, input: { since: "2026-01-02", until: "2026-01-01" }, refusal: /^read_spend serves explorations and roles/ },
  { name: "read_readings", build: readingsTools, input: { since: "not a time" }, refusal: new RegExp(READ_READINGS_REFUSAL) },
  // A product nobody reads fails just past the seat's check (AFK-14642).
  { name: "read_queue", build: queueTools, input: { product_id: "no-such-product" }, refusal: new RegExp(READ_QUEUE_REFUSAL) },
  // A release with no documents fails just past the seat's check, so no seat reads docs/store/.
  { name: "read_afk_docs", build: (s) => afkDocsTools({ ...s, dir: "/no-docs-store" }), input: {}, refusal: new RegExp(READ_AFK_DOCS_REFUSAL) },
  { name: "read_hub_log", build: (s) => hubLogTools(s, hubLogDeps), input: {}, refusal: new RegExp(HUB_LOG_REFUSAL) },
  { name: "read_cell", build: (s) => cellReadTools(s, hubLogDeps as unknown as CellReadToolDeps), input: { cell: "c", read: "events" }, refusal: new RegExp(CELL_READ_REFUSAL) },
  { name: "own_environment", build: ownEnvironmentTools, input: {}, refusal: /only a Do has an environment of its own/ },
  { name: "run_eval", build: evalTools, input: { max_cost_usd: 1 }, refusal: /only a Do runs an eval of its own/ },
  { name: "pinned_copy", build: pinnedCopyTools, input: {}, refusal: /only a Do, or the Verify of its change, starts a pinned copy/ },
  { name: "staging_reads", build: stagingReadsTools, input: { end: true }, refusal: /only a Do, the UX manager or a UX pass on afk's own product leases a read of staging's board/ },
  { name: "staging_cluster", build: stagingClusterTools, input: { end: true }, refusal: /only afk's ops manager or a Do on afk's own product reads afk's staging cluster/ },
  { name: "staging_steps", build: stagingReadsTools, input: { end: true }, refusal: /only a Do on afk's own product leases a proof's steps on staging's board/ },
  // Neither a todo nor the standard named fails just past the seat's check.
  { name: "copy_for_replay", build: stagingReadsTools, input: {}, refusal: /only a Do on afk's own product copies a todo for a replay on staging/ },
  { name: "azure_reads", build: azureReadsTools, input: { end: true }, refusal: /only afk's ops manager reads Azure as its reader/ },
  { name: "aws_spend", build: awsSpendTools, input: { read: "budget" }, refusal: /only afk's ops manager reads AWS's spend as its reader/ },
];

/** Whether the call refused this seat, rather than failing past the check. */
async function refused(check: (typeof CHECKED)[number], s: Seated): Promise<boolean> {
  const tool = check.build(s).find((t) => t.name === check.name) as TextTool;
  try {
    await tool.run(check.input as never);
    return false;
  } catch (e) {
    return check.refusal.test((e as Error).message);
  }
}

describe("a seat's surface and its tools' refusals (AFK-2567)", () => {
  it("serve every seat, on afk and off it, exactly the tools whose calls let it through", async () => {
    const client = await createClient(`Seat client ${++n}`);
    const platform = await createProduct(`Seat platform ${n}`, { clientId: client.id });
    const other = await createProduct(`Seat other ${n}`, { clientId: client.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    // A hub that names both of query_history's connections, so its reach alone decides who holds it (AFK-10253).
    vi.stubEnv("AFK_HISTORY_DB", "postgres://history@replica.invalid/afk");
    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "postgres://history@replica.invalid/afk");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const seats = [...(await seatsOn(other)), ...(await seatsOn(platform))];
    const mismatched: string[] = [];
    const reached = new Set<string>();
    for (const s of seats) {
      for (const check of CHECKED) {
        const served = s.surface.some((t) => t.name === check.name);
        const through = !(await refused(check, s));
        if (through) reached.add(check.name);
        // A job's own surface may cut further what its grants serve, as a Verify's does (AFK-1746).
        const cut = !served && !!JOB_PROFILE[s.job].surface && !JOB_PROFILE[s.job].surface!.has(check.name);
        if (served !== through && !cut) mismatched.push(`${s.label}: ${check.name} is ${served ? "served" : "not served"}, and its call ${through ? "lets it through" : "refuses it"}`);
      }
    }
    expect(mismatched).toEqual([]);
    // Every check let some seat through, so none of them passes by refusing everyone.
    expect(CHECKED.map((c) => c.name).filter((name) => !reached.has(name))).toEqual([]);
  });

  it("serves the board's readings and the pass stamps only where they mean something", async () => {
    const client = await createClient(`Seat client ${++n}`);
    const platform = await createProduct(`Seat platform ${n}`, { clientId: client.id });
    const other = await createProduct(`Seat other ${n}`, { clientId: client.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    const names = (s: Seated) => new Set(s.surface.map((t) => t.name));
    const [off, on] = [await seatsOn(other), await seatsOn(platform)];
    const at = (seats: Seated[], label: string) => names(seats.find((s) => s.label.startsWith(label))!);
    // afk's own board is read by afk's roles alone: route timings and the accessibility check.
    for (const tool of ["read_route_readings", "read_accessibility_check"]) {
      expect(at(off, "the tech_lead").has(tool)).toBe(false);
      expect(at(on, "the tech_lead").has(tool)).toBe(true);
    }
    expect(at(off, "the ops_manager").has("read_route_readings")).toBe(false);
    // Which todo holds a route's fix (AFK-7384): afk's tech lead and ops manager alone, as they read the routes.
    for (const label of ["the tech_lead", "the ops_manager"]) {
      expect(at(off, label).has("decide_route_flag")).toBe(false);
      expect(at(on, label).has("decide_route_flag")).toBe(true);
    }
    for (const label of ["a Do", "the ux_manager"]) expect(at(on, label).has("decide_route_flag")).toBe(false);
    expect(at(off, "the ux_manager").has("read_accessibility_check")).toBe(false);
    // A product's explorations by date (AFK-10237): explorations and roles alone, on afk too, never a Do, a Verify or a pass.
    for (const seats of [off, on]) {
      for (const label of ["a Do", "a Verify", "a plan Verify", "a range Verify", "a codebase pass"]) expect(at(seats, label).has("list_explorations")).toBe(false);
      for (const label of ["an exploration", "the tech_lead", "the ops_manager", "the ux_manager"]) expect(at(seats, label).has("list_explorations")).toBe(true);
    }

    // What a product's work cost (AFK-10241): explorations and roles alone, on afk too, never a Do, a Verify or a pass.
    for (const seats of [off, on]) {
      for (const s of seats) expect([s.label, names(s).has("read_spend")]).toEqual([s.label, s.job === "explore" || ["tech_lead", "ops_manager", "ux_manager"].includes(s.job)]);
    }
    // A Do and a Verify run no pass, so they stamp none; a pass stamps its own.
    for (const label of ["a Do", "a Verify"]) for (const seats of [off, on]) expect([...at(seats, label)].filter((t) => /^record_.*_pass$/.test(t))).toEqual([]);
    expect(at(off, "a codebase pass").has("record_architecture_pass")).toBe(true);
    expect(at(off, "a codebase pass").has("record_operations_pass")).toBe(false);
    expect(at(off, "the ops_manager").has("record_operations_pass")).toBe(true);
  });

  it("serves afk's UX manager and a UX pass staging's reads alone, on afk alone (AFK-10329)", async () => {
    const client = await createClient(`Seat client ${++n}`);
    const platform = await createProduct(`Seat platform ${n}`, { clientId: client.id });
    const other = await createProduct(`Seat other ${n}`, { clientId: client.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    const staging = (s: Seated) => s.surface.map((t) => t.name).filter((name) => ["staging_reads", "staging_steps", "copy_for_replay"].includes(name));
    const [off, on] = [await seatsOn(other), await seatsOn(platform)];
    expect(off.map((s) => [s.label, staging(s)])).toEqual(off.map((s) => [s.label, []]));
    const want = (s: Seated) => (s.label.startsWith("a Do ") ? ["staging_reads", "staging_steps", "copy_for_replay"] : s.label.startsWith("the ux_manager") || s.label.startsWith("a UX pass") ? ["staging_reads"] : []);
    expect(on.map((s) => [s.label, staging(s)])).toEqual(on.map((s) => [s.label, want(s)]));
  });
});
