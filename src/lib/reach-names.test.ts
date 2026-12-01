import { BY_PLATFORM } from "./domain/todos";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { needsOf, setTodoNeeds } from "@/lib/store/bound/needs";
import { createProduct, setTodoAwait, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { giveGrant } from "@/lib/store/bound/reach";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { productTools } from "./harness-mcp";
import { clientDocsTools, frontDoorTools } from "./tools/surfaces";
import type { DoSessionHooks } from "./session-channels";
import type { HarnessTool, TextTool } from "./harness-tool";
import { HIDDEN_TODO } from "./wait-loops";

/**
 * What a session is told exists (AFK-3831): on a shared hub one client's
 * name, its products' names and its todos' titles stay out of every other
 * client's sessions. A listing names the products a session reads, plus
 * afk's own; a need's end is one the session reads, and one standing on a
 * product it can't is said, never named. afk's own sessions, and the front
 * door with no session, are told everything.
 */

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

const call = async (tools: HarnessTool[], name: string, args: object = {}) => String(await tool(tools, name).run(args as never));
const names = async (tools: HarnessTool[], name: string) =>
  (JSON.parse(await call(tools, name)) as { name: string }[]).map((row) => row.name).sort();

let n = 0;
const platformSlug = process.env.AFK_HISTORY_PLATFORM;

/** Acme (two products, one todo each), Other (one product and todo) and Dev Squad, which holds afk's own product; a session on Acme's first. */
async function aBoard() {
  n += 1;
  const devSquad = await createClient(`Dev Squad ${n}`);
  const platform = await createProduct(`Platform ${n}`, { clientId: devSquad.id });
  process.env.AFK_HISTORY_PLATFORM = platform.slug;
  const acme = await createClient(`Acme ${n}`);
  const other = await createClient(`Other ${n}`);
  const mine = await createProduct(`Mine ${n}`, { clientId: acme.id });
  const sibling = await createProduct(`Sibling ${n}`, { clientId: acme.id });
  const theirs = await createProduct(`Theirs ${n}`, { clientId: other.id });
  await createDoc({ clientId: acme.id }, `Acme engagement ${n}`, "ours");
  await createDoc({ clientId: other.id }, `Other engagement ${n}`, "theirs");
  await createDoc({ clientId: devSquad.id }, `Dev Squad engagement ${n}`, "afk's");
  const myTodo = await createTodo(mine.id, "My work", BY_HUMAN);
  const siblingTodo = await createTodo(sibling.id, "Sibling's work", BY_HUMAN);
  const theirTodo = await createTodo(theirs.id, `Their secret ${n}`, BY_HUMAN);
  const session = await createSession("product", mine.id, "An exploration");
  const tools = await productTools(mine.id, session.id);
  const afk = await productTools(platform.id, (await createSession("product", platform.id, "afk exploration")).id);
  return { devSquad, platform, acme, other, mine, sibling, theirs, myTodo, siblingTodo, theirTodo, tools, afk };
}

afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

describe("list_products", () => {
  it("names a client's session its client's products and afk's, and no other client's", async () => {
    const b = await aBoard();
    expect(await names(b.tools, "list_products")).not.toContain(b.theirs.name);
    expect(await names(b.tools, "list_products")).toEqual(expect.arrayContaining([b.mine.name, b.sibling.name, b.platform.name]));
    expect(await call(b.tools, "list_products")).not.toContain(b.other.name);
  });

  it("names a kept-apart sibling only once a grant opens it", async () => {
    const b = await aBoard();
    await updateClient(b.acme.id, { productsApart: true });
    expect(await names(b.tools, "list_products")).toEqual([b.mine.name, b.platform.name].sort());
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.acme.id, width: "product", productId: b.sibling.id, givenBy: "Avery" });
    expect(await names(b.tools, "list_products")).toEqual([b.mine.name, b.platform.name, b.sibling.name].sort());
  });

  it("names another client's product once a whole-product grant opens it", async () => {
    const b = await aBoard();
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    expect(await names(b.tools, "list_products")).toContain(b.theirs.name);
  });

  it("names afk's own session every product, and so does the front door", async () => {
    const b = await aBoard();
    for (const tools of [b.afk, frontDoorTools()]) {
      expect(await names(tools, "list_products")).toEqual(expect.arrayContaining([b.mine.name, b.sibling.name, b.theirs.name, b.platform.name]));
    }
  });
});

describe("list_clients", () => {
  const rows = async (tools: HarnessTool[]) => JSON.parse(await call(tools, "list_clients")) as { name: string; docs?: { title: string }[] }[];

  it("names a product's exploration its own client with its documents, and afk's client without them", async () => {
    const b = await aBoard();
    const listed = await rows(b.tools);
    expect(listed.map((c) => c.name).sort()).toEqual([b.acme.name, b.devSquad.name].sort());
    expect(listed.find((c) => c.name === b.acme.name)?.docs?.map((d) => d.title)).toEqual([`Acme engagement ${n}`]);
    expect(listed.find((c) => c.name === b.devSquad.name)).not.toHaveProperty("docs");
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    const granted = await rows(b.tools);
    expect(granted.find((c) => c.name === b.other.name)).toEqual(expect.not.objectContaining({ docs: expect.anything() }));
  });

  it("names afk's own session every client, with its own client's documents alone", async () => {
    const b = await aBoard();
    const listed = await rows(b.afk);
    expect(listed.map((c) => c.name)).toEqual(expect.arrayContaining([b.acme.name, b.other.name, b.devSquad.name]));
    expect(listed.filter((c) => c.docs).map((c) => c.name)).toEqual([b.devSquad.name]);
  });

  it("names every client with its documents at the front door", async () => {
    const b = await aBoard();
    const listed = await rows(frontDoorTools());
    expect(listed.find((c) => c.name === b.other.name)?.docs?.map((d) => d.title)).toEqual([`Other engagement ${n}`]);
  });
});

describe("a client's exploration", () => {
  it("is listed its client's products, with their documents, and afk's without, and no other client", async () => {
    const b = await aBoard();
    await createDoc({ productId: b.platform.id }, `afk's own doc ${n}`, "x");
    const session = await createSession("client", b.acme.id, "Portfolio");
    const tools = clientDocsTools(b.acme.id, session.id);
    const products = JSON.parse(await call(tools, "list_products")) as { name: string; docs: unknown[] }[];
    expect(products.map((p) => p.name).sort()).toEqual([b.mine.name, b.sibling.name, b.platform.name].sort());
    expect(products.find((p) => p.name === b.platform.name)?.docs).toEqual([]);
    expect((JSON.parse(await call(tools, "list_clients")) as { name: string }[]).map((c) => c.name).sort()).toEqual(
      [b.acme.name, b.devSquad.name].sort(),
    );
  });
});

describe("a need's ends", () => {
  it("are written onto a sibling's todo, and refused onto another client's in the words an unknown ref gets", async () => {
    const b = await aBoard();
    await expect(call(b.tools, "add_todo", { title: "Needs theirs", needs: [b.theirTodo.ref] })).rejects.toThrow(
      `no todo ${b.theirTodo.ref} — pass each need as a todo ref`,
    );
    await expect(call(b.tools, "update_todo", { todo_id: b.myTodo.ref, needs: [b.theirTodo.ref] })).rejects.toThrow(
      `no todo ${b.theirTodo.ref} — a need names a todo by its ref`,
    );
    await call(b.tools, "update_todo", { todo_id: b.myTodo.ref, needs: [b.siblingTodo.ref] });
    expect((await needsOf(b.myTodo.id)).needs.map((t) => t.ref)).toEqual([b.siblingTodo.ref]);
    const filed = JSON.parse(await call(b.tools, "add_todo", { title: "Needs the sibling's", needs: [b.siblingTodo.ref] }));
    expect(filed.needs).toEqual([b.siblingTodo.ref]);
  });

  it("are refused to a Do's wait_for on another client's todo", async () => {
    const b = await aBoard();
    await setTodoOnActivity(BY_PLATFORM, b.myTodo.id, true);
    const hooks = { finish: vi.fn(), speaker: () => null, holdsCard: true } satisfies DoSessionHooks;
    const tools = await productTools(b.mine.id, "a-do-session", b.myTodo.id, { hooks });
    await expect(call(tools, "wait_for", { todo: b.theirTodo.ref, why: "theirs" })).rejects.toThrow(`no todo ${b.theirTodo.ref}`);
    expect(hooks.finish).not.toHaveBeenCalled();
  });

  it("are written anywhere by afk's own session", async () => {
    const b = await aBoard();
    const filed = JSON.parse(await call(b.afk, "add_todo", { title: "afk's finding", needs: [b.theirTodo.ref] }));
    expect(filed.needs).toEqual([b.theirTodo.ref]);
  });

  it("say a standing end the reader can't see, with its state, keep it through a write, and name it whole to afk's session", async () => {
    const b = await aBoard();
    await setTodoNeeds(BY_PLATFORM, b.myTodo.id, [b.theirTodo.id]);
    const theirs = await createTodo(b.theirs.id, "Their dependent", BY_HUMAN);
    await setTodoNeeds(BY_PLATFORM, theirs.id, [b.myTodo.id]);

    const read = JSON.parse(await call(b.tools, "read_todo", { todo_id: b.myTodo.ref }));
    expect(read.needs).toEqual([{ title: HIDDEN_TODO, state: "open", outcome: null }]);
    expect(read.neededBy).toEqual([{ title: HIDDEN_TODO, state: "open", outcome: null }]);
    const listed = JSON.parse(await call(b.tools, "list_todos", {}));
    expect(listed.open.find((t: { ref: string }) => t.ref === b.myTodo.ref).unmetNeeds).toEqual([HIDDEN_TODO]);
    for (const said of [JSON.stringify(read), JSON.stringify(listed)]) {
      for (const secret of [b.theirTodo.ref, b.theirTodo.title, theirs.ref, b.theirs.name]) expect(said).not.toContain(secret);
    }

    // A session can't name a need it can't see, so cutting its needs leaves that one.
    await call(b.tools, "update_todo", { todo_id: b.myTodo.ref, needs: [] });
    expect((await needsOf(b.myTodo.id)).needs.map((t) => t.ref)).toEqual([b.theirTodo.ref]);

    const whole = JSON.parse(await call(b.afk, "read_todo", { todo_id: b.myTodo.ref }));
    expect(whole.needs).toMatchObject([{ ref: b.theirTodo.ref, title: b.theirTodo.title }]);
    expect(whole.neededBy).toMatchObject([{ ref: theirs.ref, title: "Their dependent" }]);
  });
});

describe("a todo's wait", () => {
  it("is named whole where the reader sees what it waits on, with the Do's why", async () => {
    const b = await aBoard();
    await setTodoWait(BY_PLATFORM, b.myTodo.id, { on: { kind: "todo", todoId: b.siblingTodo.id, ref: b.siblingTodo.ref }, why: "the sibling's tier first" });
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: b.myTodo.ref })).parked).toEqual({
      on: `${b.siblingTodo.ref} closing`,
      kind: "todo",
      why: "the sibling's tier first",
    });
  });

  it("is said as hidden, without its why, where the work is another client's, and named whole to afk's session", async () => {
    const b = await aBoard();
    const why = `waiting for ${b.theirTodo.ref} to land`;
    await setTodoWait(BY_PLATFORM, b.myTodo.id, { on: { kind: "todo", todoId: b.theirTodo.id, ref: b.theirTodo.ref }, why });
    const read = JSON.parse(await call(b.tools, "read_todo", { todo_id: b.myTodo.ref }));
    expect(read.parked).toEqual({ on: "work on a product you can't see closing", kind: "todo" });
    expect(JSON.stringify(read)).not.toContain(b.theirTodo.ref);
    expect(JSON.parse(await call(b.afk, "read_todo", { todo_id: b.myTodo.ref })).parked).toEqual({ on: `${b.theirTodo.ref} closing`, kind: "todo", why });
  });

  it("standing on a todo nobody is on names its carrier only where the reader sees it", async () => {
    const b = await aBoard();
    const wait = { kind: "delivery" as const, target: "stg", repo: "app", commit: "3e43ff2aa" };
    await setTodoAwait(BY_PLATFORM, b.myTodo.id, { ...wait, by: b.siblingTodo.ref }, null, "2099-01-01");
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: b.myTodo.ref }))).toMatchObject({
      waitsOn: `stg carrying app 3e43ff2, which ${b.siblingTodo.ref} delivers`,
      recheckOn: "2099-01-01",
    });
    await setTodoAwait(BY_PLATFORM, b.myTodo.id, { ...wait, by: b.theirTodo.ref }, null, "2099-01-01");
    const read = JSON.parse(await call(b.tools, "read_todo", { todo_id: b.myTodo.ref }));
    expect(read.waitsOn).toBe("stg carrying app 3e43ff2");
    expect(read).not.toHaveProperty("parked");
  });
});
