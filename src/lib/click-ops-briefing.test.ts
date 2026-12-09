import { afterEach, describe, expect, it } from "vitest";
import { createProduct, getProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { setClickOps } from "@/lib/click-ops-switch";
import { PROOF_STEPS_RULE, STAGING_STEPS_ASK_RULE, stagingStepsClause } from "./preambles";
import { resolveSeat } from "@/lib/harness-mcp";
import { specFor } from "./session-specs";
import "./session-wire";

/*
 * AFK-10228: what a session is told about sourcing an act reads the Click
 * ops switch as its spawn finds it. Read through `specFor`, the spec a start
 * or a revive builds, and `resolveSeat`, the seat its tools are served by.
 */
describe("the briefs as a spawn reads the Click ops switch", () => {
  afterEach(async () => await setClickOps(false));

  async function seats() {
    const product = await createProduct(`Click ops briefs ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    const todo = await createTodo(product.id, "Make the fixture App", BY_HUMAN);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const briefing = async (id: string) => (await specFor((await getSession(id))!)).systemPromptAppend;
    return { product, todo, ops: ops.id, do: doRow.id, briefing };
  }

  it("tells the ops manager and a Do today's sourcing order while the switch is off, and serves a seat no click ops", async () => {
    const s = await seats();
    for (const id of [s.ops, s.do]) {
      const text = await s.briefing(id);
      expect(text).toContain("(4) An ask, and only where one of the four walls stands.");
      expect(text).not.toMatch(/click op in afk's browser/);
    }
    expect((await resolveSeat(s.product.id, s.ops)).clickOps).toBeUndefined();
  });

  it("tells them the click op routes once an Admin has turned the switch on, and serves the seat the facts", async () => {
    const s = await seats();
    await setClickOps(true);
    const ops = await s.briefing(s.ops);
    expect(ops).toContain("(3) A device-code run, on Azure, GitHub, AWS and Google alone:");
    expect(ops).toContain("(4) A click op in afk's browser, on a platform afk's list holds (GitHub and Vercel)");
    expect(ops).toMatch(/A platform's first click op makes afk a scoped key of its own there/);
    const doText = await s.briefing(s.do);
    expect(doText).toContain("(4) A click op in afk's browser");
    expect(doText).toMatch(/A person signs in only on a click op/);
    expect((await resolveSeat(s.product.id, s.ops)).clickOps).toEqual({ on: true, platforms: ["GitHub", "Vercel"], deviceCode: ["Azure", "GitHub", "AWS", "Google"] });
  });
});

/*
 * AFK-13477: every Do hears that a proof's steps are its own, and on afk's
 * own product a Do hears staging_steps' routes and the ops manager hears
 * that a step on staging's board is never an ask, as the spawn finds the
 * product: `isPlatformProduct`, read through `AFK_HISTORY_PLATFORM`.
 */
describe("the briefs on a proof's own steps", () => {
  const was = process.env.AFK_HISTORY_PLATFORM;
  afterEach(() => {
    if (was === undefined) delete process.env.AFK_HISTORY_PLATFORM;
    else process.env.AFK_HISTORY_PLATFORM = was;
  });

  async function briefings() {
    const product = await createProduct(`Proof steps briefs ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    const todo = await createTodo(product.id, "Check the page", BY_HUMAN);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const briefing = async (id: string) => (await specFor((await getSession(id))!)).systemPromptAppend;
    return { slug: (await getProduct(product.id))!.slug!, ops: () => briefing(ops.id), do: () => briefing(doRow.id) };
  }

  it("tells a Do on any product its proof's steps are its own, and nothing of staging's board", async () => {
    const b = await briefings();
    const doText = await b.do();
    expect(doText).toContain(PROOF_STEPS_RULE);
    expect(doText).not.toContain(stagingStepsClause(true));
    expect(await b.ops()).not.toContain(STAGING_STEPS_ASK_RULE);
  });

  it("tells a Do on afk staging_steps' routes, and afk's ops manager that a step on staging's board is never an ask", async () => {
    const b = await briefings();
    process.env.AFK_HISTORY_PLATFORM = b.slug;
    const doText = await b.do();
    expect(doText).toContain(PROOF_STEPS_RULE);
    expect(doText).toContain(stagingStepsClause(true));
    expect(await b.ops()).toContain(STAGING_STEPS_ASK_RULE);
  });
});
