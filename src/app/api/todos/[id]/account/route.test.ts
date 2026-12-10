import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createAccount, setAccountHolder, setAccountShare } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { listSettingWrites, signInPerson } from "@/lib/store/bound/people";
import { createProduct, getTodo, setTodoAccount, setTodoOwner } from "@/lib/store/bound/products";
import { BY_PLATFORM } from "@/lib/domain/todos";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";
import { API_ROUTES } from "@/lib/route-manifest";
import { strictSchema } from "@/lib/harness-tool";
import { sideDoorTools } from "@/lib/tools/side-door";
import { GET, PATCH } from "./route";
import { SEAT_READ_MS } from "@/lib/todo-model";

// The press's deadline, shortened in the hung seat's case alone (AFK-9050): every other case reads the seat by the real one.
const deadline = vi.hoisted(() => ({ ms: null as number | null }));
vi.mock("@/lib/todo-model", async (real) => {
  const model = await real<typeof import("@/lib/todo-model")>();
  return { ...model, seatDeadline: (now = Date.now()) => (deadline.ms === null ? model.seatDeadline(now) : now + deadline.ms) };
});

/** The door's cut on a person's request, rule 2.33. */
const DOOR_CUT_MS = 15_000;

// The seat's own list, as the stand-in seat lists it: Auto, Claude's and a GPT (`kiro-stub.ts`).
const seat = vi.hoisted(() => ({ fails: false, hangs: false, before: null as null | (() => Promise<void>) }));
vi.mock("@/lib/kiro-catalogue", async (real) => ({
  ...(await real<typeof import("@/lib/kiro-catalogue")>()),
  readSeatListed: async () => {
    if (seat.hangs) return await new Promise<never>(() => {});
    if (seat.fails) throw new Error("Kiro answered 500");
    await seat.before?.();
    return [
      { id: "auto", name: "Auto" },
      { id: "claude-opus-5.5", name: "Claude Opus 5.5" },
      { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    ];
  },
}));

/*
 * Who may pin a todo to an account (AFK-7264, the Security lead's term 3 in
 * AFK-7253): one route, an Admin at All clients' alone, never a session's,
 * a driver's or a machine's, each write recorded with the person and the
 * time; and no session tool takes an account at all.
 */

const tag = () => randomBytes(5).toString("hex");
const ADMIN_ALL = { [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }), [PERSON_HEADER]: "person:ada" };

async function board() {
  const n = tag();
  const client = await createClient(`Route ${n}`);
  const shared = await createAccount(`Shared ${n}`, `/tokens/shared-${n}`, { provider: "anthropic" });
  const elsewhere = await createAccount(`Elsewhere ${n}`, `/tokens/elsewhere-${n}`, { provider: "anthropic" });
  await setAccountShare(shared.id, client.id, 1);
  const product = await createProduct(`Route ${n}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Pin me", { creator: "human" });
  return { client, shared, elsewhere, product, todo };
}

const patch = (id: string, body: unknown, headers: Record<string, string>) =>
  PATCH(new Request(`http://x/api/todos/${id}/account`, { method: "PATCH", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id }) });
const get = async (id: string, headers: Record<string, string>) =>
  (await (await GET(new Request(`http://x/api/todos/${id}/account`, { headers }), { params: Promise.resolve({ id }) })).json()) as {
    account: { id: string; name: string } | null;
    product: { name: string };
    model?: string | null;
    options?: { id: string }[];
  };

describe("PATCH /api/todos/[id]/account (AFK-7264)", () => {
  it("needs an Admin at All clients in the route manifest", () => {
    expect(API_ROUTES["/api/todos/[id]/account"].PATCH).toMatchObject({ need: "adminAll" });
  });

  it("refuses a runner's, a session's and a driver's token, and a call no proxy named", async () => {
    const b = await board();
    for (const who of ["runner:abc", "research:abc", "driver:copy.example", "cell:c1", "mac:m1", null]) {
      const headers: Record<string, string> = { ...ADMIN_ALL };
      if (who) headers[PERSON_HEADER] = who;
      else delete headers[PERSON_HEADER];
      expect((await patch(b.todo.id, { accountId: b.shared.id }, headers)).status, String(who)).toBe(403);
    }
    expect((await getTodo(b.todo.id))?.accountId).toBeNull();
  });

  it("pins an account the client may run on, and records who and when in setting_writes", async () => {
    const b = await board();
    const ada = await signInPerson({ issuer: "https://idp.example", subject: `ada-${tag()}`, name: "Ada" });
    const res = await patch(b.todo.id, { accountId: b.shared.id }, { ...ADMIN_ALL, [PERSON_HEADER]: `person:${ada.id}` });
    expect(res.status).toBe(200);
    expect((await getTodo(b.todo.id))?.accountId).toBe(b.shared.id);
    const write = (await listSettingWrites(50)).find((w) => w.what === "todo.account" && w.scope === `product:${b.product.id}`);
    expect(write).toMatchObject({ person: { id: ada.id, name: "Ada" }, value: { todo: b.todo.ref, account: b.shared.id } });
    expect(Date.parse(write!.at)).toBeGreaterThan(Date.now() - 60_000);
    // And gives it back to its product's pool.
    expect((await patch(b.todo.id, { accountId: null }, ADMIN_ALL)).status).toBe(200);
    expect((await getTodo(b.todo.id))?.accountId).toBeNull();
  });

  it("refuses an account the client may not run on, and one its holder may not run this todo's work on (AFK-10261)", async () => {
    const b = await board();
    const refused = await patch(b.todo.id, { accountId: b.elsewhere.id }, ADMIN_ALL);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe(`${b.elsewhere.name} is not an account this todo's client may run on`);
    const seat = await createAccount(`Seat ${tag()}`, `/tokens/seat-${tag()}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    await setAccountShare(seat.id, b.client.id, 1);
    await setAccountHolder(seat.id, { id: `person-ada-${tag()}`, name: "Ada" });
    await setTodoOwner(BY_PLATFORM, b.todo.id, { id: "person-bob", name: "Bob" });
    const held = await patch(b.todo.id, { accountId: seat.id }, ADMIN_ALL);
    expect(held.status).toBe(403);
    expect(((await held.json()) as { error: string }).error).toBe(`needs an account its owner may use: ${seat.name} is Ada's subscription, and Bob owns this work`);
    expect((await getTodo(b.todo.id))?.accountId).toBeNull();
    expect((await get(b.todo.id, ADMIN_ALL)).options?.map((o) => o.id)).not.toContain(seat.id);
  });

  it("pins a Kiro seat on a client's product's todo its holder owns, and offers it (AFK-10261)", async () => {
    const b = await board();
    const ada = { id: `person-ada-${tag()}`, name: "Ada" };
    const seat = await createAccount(`Seat ${tag()}`, `/tokens/seat-${tag()}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    await setAccountShare(seat.id, b.client.id, 1);
    await setAccountHolder(seat.id, ada);
    await setTodoOwner(BY_PLATFORM, b.todo.id, ada);
    expect((await get(b.todo.id, ADMIN_ALL)).options?.map((o) => o.id)).toContain(seat.id);
    expect((await patch(b.todo.id, { accountId: seat.id }, ADMIN_ALL)).status).toBe(200);
    expect((await getTodo(b.todo.id))?.accountId).toBe(seat.id);
  });

  it("shows the value to everyone and the accounts to choose from only to an Admin at All clients", async () => {
    const b = await board();
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [b.product.id]: "member" } }), [PERSON_HEADER]: "person:bob" };
    expect(await get(b.todo.id, member)).toEqual({ account: null, model: null, product: { name: b.product.name } });
    await patch(b.todo.id, { accountId: b.shared.id }, ADMIN_ALL);
    const seen = await get(b.todo.id, member);
    expect(seen).toEqual({ account: { id: b.shared.id, name: b.shared.name, kiro: false }, model: null, product: { name: b.product.name } });
    const admin = await get(b.todo.id, ADMIN_ALL);
    expect(admin.options?.map((o) => o.id)).toContain(b.shared.id);
    expect(admin.options?.map((o) => o.id)).not.toContain(b.elsewhere.id);
  });
});

describe("the Kiro model named on a pin (AFK-8575)", () => {
  afterEach(() => {
    seat.fails = false;
    seat.hangs = false;
    seat.before = null;
  });

  /** A todo on a client's product pinned to a Kiro seat shared to the client, the seat's holder owning the todo. */
  async function kiroPinned() {
    const b = await board();
    const kiro = await createAccount(`Kiro ${tag()}`, `/tokens/kiro-${tag()}`, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1" },
      modelMap: { default: "claude-sonnet-5.5" },
    });
    await setAccountShare(kiro.id, b.client.id, 1);
    const holder = { id: `person-holder-${tag()}`, name: "Holder" };
    await setAccountHolder(kiro.id, holder);
    await setTodoOwner(BY_PLATFORM, b.todo.id, holder);
    expect((await patch(b.todo.id, { accountId: kiro.id }, ADMIN_ALL)).status).toBe(200);
    return { ...b, kiro };
  }
  const models = async (id: string, headers: Record<string, string>) =>
    await GET(new Request(`http://x/api/todos/${id}/account?models=1`, { headers }), { params: Promise.resolve({ id }) });

  it("lists the seat's whole list, Auto and GPT included, to an Admin at All clients alone, with the model Settings gives", async () => {
    const b = await kiroPinned();
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [b.product.id]: "member" } }), [PERSON_HEADER]: "person:bob" };
    expect((await models(b.todo.id, member)).status).toBe(403);
    const res = await models(b.todo.id, ADMIN_ALL);
    expect(res.status).toBe(200);
    const said = (await res.json()) as { models: { id: string }[]; settings: string | null };
    expect(said.models.map((m) => m.id)).toEqual(["auto", "claude-opus-5.5", "gpt-5.6-terra"]);
    expect(said.settings).toMatch(/^claude-/);
    seat.fails = true;
    expect((await models(b.todo.id, ADMIN_ALL)).status).toBe(502);
  });

  it("names a model the seat lists, records who and when, and shows it to everyone", async () => {
    const b = await kiroPinned();
    const ada = await signInPerson({ issuer: "https://idp.example", subject: `ada-${tag()}`, name: "Ada" });
    expect((await patch(b.todo.id, { model: "auto" }, { ...ADMIN_ALL, [PERSON_HEADER]: `person:${ada.id}` })).status).toBe(200);
    expect((await getTodo(b.todo.id))?.accountModel).toBe("auto");
    const write = (await listSettingWrites(50)).find((w) => w.what === "todo.account_model" && w.scope === `product:${b.product.id}`);
    expect(write).toMatchObject({ person: { id: ada.id, name: "Ada" }, value: { todo: b.todo.ref, account: b.kiro.id, model: "auto" } });
    expect(Date.parse(write!.at)).toBeGreaterThan(Date.now() - 60_000);
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [b.product.id]: "member" } }), [PERSON_HEADER]: "person:bob" };
    expect(await get(b.todo.id, member)).toEqual({ account: { id: b.kiro.id, name: b.kiro.name, kiro: true }, model: "auto", product: { name: b.product.name } });
    // A session's token is refused, as for the pin.
    expect((await patch(b.todo.id, { model: "gpt-5.6-terra" }, { ...ADMIN_ALL, [PERSON_HEADER]: "runner:abc" })).status).toBe(403);
    // Clearing it gives the Do back to its dials.
    expect((await patch(b.todo.id, { model: null }, ADMIN_ALL)).status).toBe(200);
    expect((await getTodo(b.todo.id))?.accountModel).toBeNull();
  });

  it("refuses a model the seat doesn't list, one it can't read, and any model on a pin that isn't Kiro", async () => {
    const b = await kiroPinned();
    expect((await patch(b.todo.id, { model: "claude-nobody-1" }, ADMIN_ALL)).status).toBe(400);
    seat.fails = true;
    expect((await patch(b.todo.id, { model: "auto" }, ADMIN_ALL)).status).toBe(502);
    expect((await getTodo(b.todo.id))?.accountModel).toBeNull();
    seat.fails = false;
    await patch(b.todo.id, { accountId: b.shared.id }, ADMIN_ALL);
    expect((await patch(b.todo.id, { model: "auto" }, ADMIN_ALL)).status).toBe(409);
    await patch(b.todo.id, { accountId: null }, ADMIN_ALL);
    expect((await patch(b.todo.id, { model: "auto" }, ADMIN_ALL)).status).toBe(409);
  });

  it("answers a seat that never answers in words within the press's deadline, and writes nothing (Verification standard 2.33)", async () => {
    const b = await kiroPinned();
    seat.hangs = true;
    const short = (deadline.ms = 300);
    onTestFinished(() => void (deadline.ms = null));
    const took = Date.now();
    const listed = await models(b.todo.id, ADMIN_ALL);
    expect(listed.status).toBe(504);
    expect(await listed.json()).toEqual({ error: `Couldn't read ${b.kiro.name}'s models in time` });
    const picked = await patch(b.todo.id, { model: "auto" }, ADMIN_ALL);
    expect(picked.status).toBe(504);
    // Each press waited out its deadline, and no longer.
    const ms = Date.now() - took;
    expect(ms).toBeGreaterThanOrEqual(2 * short);
    expect(ms).toBeLessThan(2 * short + 2_000);
    expect((await getTodo(b.todo.id))?.accountModel).toBeNull();
  });

  it("gives a press its seat for less than the door's cut", () => {
    expect(SEAT_READ_MS).toBeLessThan(DOOR_CUT_MS);
  });

  it("writes no model onto a pin that moved while the seat was read (Verification standard 2.6)", async () => {
    const b = await kiroPinned();
    seat.before = async () => {
      await setTodoAccount(BY_PLATFORM, b.todo.id, b.shared.id);
    };
    const res = await patch(b.todo.id, { model: "auto" }, ADMIN_ALL);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This todo's account changed; choose the model again" });
    const now = await getTodo(b.todo.id);
    expect(now?.accountId).toBe(b.shared.id);
    expect(now?.accountModel).toBeNull();
    expect((await listSettingWrites(50)).some((w) => w.what === "todo.account_model" && w.scope === `product:${b.product.id}`)).toBe(false);
  });

  it("clears the model when the pin moves or is cleared, and keeps it when the pin is pressed again", async () => {
    const b = await kiroPinned();
    await patch(b.todo.id, { model: "auto" }, ADMIN_ALL);
    await patch(b.todo.id, { accountId: b.kiro.id }, ADMIN_ALL);
    expect((await getTodo(b.todo.id))?.accountModel).toBe("auto");
    await patch(b.todo.id, { accountId: b.shared.id }, ADMIN_ALL);
    expect((await getTodo(b.todo.id))?.accountModel).toBeNull();
    await patch(b.todo.id, { accountId: b.kiro.id }, ADMIN_ALL);
    await patch(b.todo.id, { model: "auto" }, ADMIN_ALL);
    await patch(b.todo.id, { accountId: null }, ADMIN_ALL);
    expect((await getTodo(b.todo.id))?.accountModel).toBeNull();
  });
});

describe("no session tool takes an account (AFK-7264)", () => {
  it("refuses `account` on add_todo, update_todo and edit_todo", () => {
    const tools = sideDoorTools("p1", "s1");
    const inputs: Record<string, Record<string, unknown>> = {
      add_todo: { title: "A todo", account: "acct-1" },
      update_todo: { todo_id: "AFK-1", title: "A todo", account: "acct-1" },
      edit_todo: { todo_id: "AFK-1", old_string: "a", new_string: "b", account: "acct-1" },
    };
    for (const [name, input] of Object.entries(inputs)) {
      const tool = tools.find((t) => t.name === name)!;
      const schema = strictSchema(tool.schema);
      const parsed = schema.safeParse(input);
      expect(parsed.success, name).toBe(false);
      const { account: _, ...rest } = input;
      expect(schema.safeParse(rest).success, `${name} without it`).toBe(true);
    }
  });
});

/**
 * Proof session, a proof's steps on staging's fixture board (AFK-13307):
 * the proxy holds it to a todo of a product it is Admin of (the manifest's
 * `fixture` rule), and the route to an account the todo's client may run on.
 */
describe("PATCH and GET /api/todos/[id]/account as Proof session (AFK-13307)", () => {
  const asProof = (b: { client: { id: string }; product: { id: string } }, pressedBy: string | null = "AFK-9601") => ({
    [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: { [b.client.id]: "admin" }, products: { [b.product.id]: "admin" } }),
    [PERSON_HEADER]: "person:proof-session",
    ...(pressedBy ? { [PRESSED_BY_HEADER]: pressedBy } : {}),
  });

  it("holds Proof session to the todo's product's scope in the manifest, where a person needs Admin at All clients", () => {
    expect(API_ROUTES["/api/todos/[id]/account"].PATCH?.fixture).toEqual({ need: "admin", where: { at: "todo", param: "id" } });
  });

  it("pins an account the client may run on, records the leasing session beside the write, and refuses one it may not", async () => {
    const b = await board();
    expect((await patch(b.todo.id, { accountId: b.shared.id }, asProof(b))).status).toBe(200);
    expect((await getTodo(b.todo.id))?.accountId).toBe(b.shared.id);
    const write = (await listSettingWrites(50)).find((w) => w.what === "todo.account" && w.scope === `product:${b.product.id}`);
    expect(write?.value).toEqual({ todo: b.todo.ref, account: b.shared.id, pressedBy: "AFK-9601" });
    expect((await patch(b.todo.id, { accountId: b.elsewhere.id }, asProof(b))).status).toBe(403);
    expect((await getTodo(b.todo.id))?.accountId).toBe(b.shared.id);
  });

  it("shows Proof session the accounts it may pin to on a product it is Admin of, and the same sight with no ref none", async () => {
    const b = await board();
    expect((await get(b.todo.id, asProof(b))).options).toEqual((await get(b.todo.id, ADMIN_ALL)).options);
    expect((await get(b.todo.id, asProof(b))).options?.map((o) => o.id)).toContain(b.shared.id);
    expect((await get(b.todo.id, asProof(b, null))).options).toBeUndefined();
  });
});
