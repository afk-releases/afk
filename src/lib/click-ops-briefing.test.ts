import { afterEach, describe, expect, it } from "vitest";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { setClickOps } from "@/lib/click-ops-switch";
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
