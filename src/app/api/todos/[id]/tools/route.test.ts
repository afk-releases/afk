import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { listSettingWrites, signInPerson } from "@/lib/store/bound/people";
import { createProduct, todoToolsByCommand } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";
import { API_ROUTES } from "@/lib/route-manifest";
import { strictSchema } from "@/lib/harness-tool";
import { sideDoorTools } from "@/lib/tools/side-door";
import { GET, PATCH } from "./route";

/*
 * Who may move a todo's Dos to afk's tools as a shell command (AFK-7507),
 * as AFK-7264's pin is held: one route, an Admin at All clients' alone,
 * never a session's, a driver's or a machine's, each write recorded with
 * the person and the time; and no session tool takes the setting at all.
 */

const tag = () => randomBytes(5).toString("hex");
const ADMIN_ALL = { [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }), [PERSON_HEADER]: "person:ada" };

async function aTodo() {
  const product = await createProduct(`Tools route ${tag()}`);
  return await createTodo(product.id, "Move me", { creator: "human" });
}

const patch = (id: string, body: unknown, headers: Record<string, string>) =>
  PATCH(new Request(`http://x/api/todos/${id}/tools`, { method: "PATCH", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id }) });
const get = async (id: string) => (await (await GET(new Request(`http://x/api/todos/${id}/tools`), { params: Promise.resolve({ id }) })).json()) as { toolsByCommand: boolean };

describe("PATCH /api/todos/[id]/tools (AFK-7507)", () => {
  it("needs an Admin at All clients in the route manifest, and a reader of the todo to read it", () => {
    expect(API_ROUTES["/api/todos/[id]/tools"].PATCH).toMatchObject({ need: "adminAll" });
    expect(API_ROUTES["/api/todos/[id]/tools"].GET).toMatchObject({ need: "read" });
  });

  it("refuses a runner's, a session's, a driver's and a machine's token, and a call no proxy named", async () => {
    const todo = await aTodo();
    for (const who of ["runner:abc", "research:abc", "driver:copy.example", "cell:c1", "mac:m1", null]) {
      const headers: Record<string, string> = { ...ADMIN_ALL };
      if (who) headers[PERSON_HEADER] = who;
      else delete headers[PERSON_HEADER];
      expect((await patch(todo.id, { toolsByCommand: true }, headers)).status, String(who)).toBe(403);
    }
    expect(await todoToolsByCommand(todo.id)).toBe(false);
  });

  it("sets it, records who and when in setting_writes, and sets it back", async () => {
    const todo = await aTodo();
    expect(await get(todo.id)).toEqual({ toolsByCommand: false });
    const ada = await signInPerson({ issuer: "https://idp.example", subject: `ada-${tag()}`, name: "Ada" });
    const res = await patch(todo.id, { toolsByCommand: true }, { ...ADMIN_ALL, [PERSON_HEADER]: `person:${ada.id}` });
    expect(res.status).toBe(200);
    expect(await get(todo.id)).toEqual({ toolsByCommand: true });
    const write = (await listSettingWrites(50)).find((w) => w.what === "todo.tools" && w.scope === `product:${todo.productId}`);
    expect(write).toMatchObject({ person: { id: ada.id, name: "Ada" }, value: { todo: todo.ref, toolsByCommand: true } });
    expect(Date.parse(write!.at)).toBeGreaterThan(Date.now() - 60_000);
    expect((await patch(todo.id, { toolsByCommand: false }, ADMIN_ALL)).status).toBe(200);
    expect(await get(todo.id)).toEqual({ toolsByCommand: false });
  });

  it("refuses a body that names no way", async () => {
    const todo = await aTodo();
    expect((await patch(todo.id, { toolsByCommand: "yes" }, ADMIN_ALL)).status).toBe(400);
    expect((await patch(todo.id, {}, ADMIN_ALL)).status).toBe(400);
  });
});

describe("no session tool takes the Tools setting (AFK-7507)", () => {
  it("refuses `toolsByCommand` on add_todo, update_todo and edit_todo", () => {
    const tools = sideDoorTools("p1", "s1");
    const inputs: Record<string, Record<string, unknown>> = {
      add_todo: { title: "A todo", toolsByCommand: true },
      update_todo: { todo_id: "AFK-1", title: "A todo", toolsByCommand: true },
      edit_todo: { todo_id: "AFK-1", old_string: "a", new_string: "b", toolsByCommand: true },
    };
    for (const [name, input] of Object.entries(inputs)) {
      const schema = strictSchema(tools.find((t) => t.name === name)!.schema);
      expect(schema.safeParse(input).success, name).toBe(false);
      const { toolsByCommand: _, ...rest } = input;
      expect(schema.safeParse(rest).success, `${name} without it`).toBe(true);
    }
  });
});

/** Proof session, a proof's steps on staging's fixture board (AFK-13307), held by the manifest to a todo of a product it is Admin of. */
describe("PATCH /api/todos/[id]/tools as Proof session (AFK-13307)", () => {
  it("holds Proof session to the todo's product's scope in the manifest, where a person needs Admin at All clients", () => {
    expect(API_ROUTES["/api/todos/[id]/tools"].PATCH?.fixture).toEqual({ need: "admin", where: { at: "todo", param: "id" } });
  });

  it("sets it, recording the leasing session beside the write", async () => {
    const todo = await aTodo();
    const proof = {
      [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: {}, products: { [todo.productId]: "admin" } }),
      [PERSON_HEADER]: "person:proof-session",
      [PRESSED_BY_HEADER]: "AFK-9601",
    };
    expect((await patch(todo.id, { toolsByCommand: true }, proof)).status).toBe(200);
    expect(await get(todo.id)).toEqual({ toolsByCommand: true });
    const write = (await listSettingWrites(50)).find((w) => w.what === "todo.tools" && w.scope === `product:${todo.productId}`);
    expect(write?.value).toEqual({ todo: todo.ref, toolsByCommand: true, pressedBy: "AFK-9601" });
  });
});
