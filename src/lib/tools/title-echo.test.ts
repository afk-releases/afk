import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { productTools } from "@/lib/harness-mcp";
import { ROLL_UP_RULE } from "@/lib/wakes";
import { sideDoorTools } from "./side-door";
import type { HarnessTool, TextTool } from "../harness-tool";

/*
 * AFK-5950, AFK-9452: each tool that writes a title leads its answer with a
 * `retitle` sentence where the row that shows the title cuts it on a laptop,
 * showing what is left and asking for a headline, and says nothing of a title
 * that shows whole. Never a number.
 */

const LONG = "The weekly median of agent-written todo titles drifted well past what Plan's row shows after AFK-1353's change";
const SHORT = "Titles show as Plan cuts them";

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}
const answer = async (tools: HarnessTool[], name: string, args: object) => String(await tool(tools, name).run(args as never));
const json = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(await answer(tools, name, args));

let n = 0;
async function aSession() {
  n += 1;
  const client = await createClient(`Echo ${n}`);
  const product = await createProduct(`Echoed ${n}`, { clientId: client.id });
  const session = await createSession("product", product.id, "An exploration");
  return { product, session, tools: await productTools(product.id, session.id) };
}

/** The answer leads with the ask: the cut, what is left of `title`, and the tool to retitle with. */
function expectAsk(said: string, title: string, retitleWith: string) {
  expect(said.startsWith('{"retitle":')).toBe(true);
  const { retitle } = JSON.parse(said) as { retitle: string };
  const cut = /"([^"]+)…"/.exec(retitle)?.[1];
  expect(cut && title.startsWith(cut.trimEnd())).toBe(true);
  expect(retitle).toContain(`as a headline with ${retitleWith} before going on`);
  expect(retitle.split(/[.!?](\s|$)/).filter((s) => s?.trim()).length).toBe(1);
  expect(said).not.toMatch(/shows whole|\b\d+ ?(characters|chars|px)\b/);
}

const whole = (said: string) => {
  expect(JSON.parse(said)).not.toHaveProperty("retitle");
  expect(said).not.toMatch(/onPlan|onExplorations|shows whole/);
};

describe("a filed title a laptop cuts asks for a shorter one", () => {
  it("add_todo: a long title asked to be retitled, a short one not", async () => {
    const { tools } = await aSession();
    expectAsk(await answer(tools, "add_todo", { title: LONG }), LONG, "update_todo");
    whole(await answer(tools, "add_todo", { title: SHORT }));
  });

  it("add_todo through the side door, naming the product", async () => {
    const { product } = await aSession();
    const door = sideDoorTools();
    expectAsk(await answer(door, "add_todo", { title: LONG, product_id: product.id }), LONG, "update_todo");
    whole(await answer(door, "add_todo", { title: SHORT, product_id: product.id }));
  });

  it("update_todo, only when the call changes the title", async () => {
    const { tools } = await aSession();
    const filed = await json(tools, "add_todo", { title: SHORT });
    expectAsk(await answer(tools, "update_todo", { todo_id: filed.ref, title: LONG }), LONG, "update_todo");
    expect(await json(tools, "update_todo", { todo_id: filed.ref, body: "words" })).not.toHaveProperty("retitle");
    whole(await answer(tools, "update_todo", { todo_id: filed.ref, title: SHORT }));
  });

  it("create_epic and update_epic, after the epic's pill, naming update_epic", async () => {
    const { tools } = await aSession();
    whole(await answer(tools, "create_epic", { title: SHORT, label: "Echo" }));
    expectAsk(await answer(tools, "create_epic", { title: LONG, label: "Echo" }), LONG, "update_epic");
    const epic = await json(tools, "create_epic", { title: SHORT, label: "Echo" });
    expectAsk(await answer(tools, "update_epic", { epic: epic.ref, title: LONG }), LONG, "update_epic");
    expect(await json(tools, "update_epic", { epic: epic.ref, body: "words" })).not.toHaveProperty("retitle");
    whole(await answer(tools, "update_epic", { epic: epic.ref, title: SHORT }));
  });

  it("set_title, where the Explorations list cuts the name", async () => {
    const { tools } = await aSession();
    whole(await answer(tools, "set_title", { title: SHORT }));
    const long = `${LONG}, and then it keeps going with more words than two lines of the list can hold`;
    expectAsk(await answer(tools, "set_title", { title: long }), long, "set_title");
  });
});

describe("a check or roll-up title names the work, and its refs go in the body (AFK-9452, AFK-11260)", () => {
  it("close_todo's live_check asks for a title opening with the work's verb, naming what it reads and where", () => {
    const field = tool(sideDoorTools(), "close_todo").schema.live_check as { description?: string };
    expect(field.description).toContain(
      'Its title names the work, opening with its verb, such as "Check that…" or "Read…", and says what it reads and where, and the ref of the todo you are closing goes in its body',
    );
  });

  it("a finding wake's roll-up title names the work the findings ask for, and the wake, date and refs go in its body", () => {
    expect(ROLL_UP_RULE).toContain(
      "its title names the work the findings ask for, opening with its verb, and its body names the wake, its date and the refs it read",
    );
  });
});
