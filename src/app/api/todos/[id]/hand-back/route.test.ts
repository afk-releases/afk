import { afterEach, describe, expect, it, vi } from "vitest";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { queue } from "@/lib/order-testing";
import { readOrders } from "@/lib/order-read";
import { roleWakes } from "@/lib/role-wakes";
import { ROLE_WORDS_SETTLE_MS, sweepRoleWords } from "@/lib/role-words";
import { handBack } from "@/lib/ask-hand-back";
import { log } from "@/lib/log";
import { PERSON_HEADER } from "@/lib/sign-in";
import { requestNote, withRequestNote, type RequestNote } from "@/lib/request-note";
import { POST } from "./route";

/** A place that fails after the press, where `fail` says why: the only way left to fail it (AFK-12885). */
const placing = vi.hoisted(() => ({ fail: null as string | null }));
vi.mock("@/lib/place", async (actual) => {
  const real = await actual<typeof import("@/lib/place")>();
  return {
    ...real,
    placeTodo: async (...args: Parameters<typeof real.placeTodo>) => {
      if (placing.fail) throw new Error(placing.fail);
      return await real.placeTodo(...args);
    },
  };
});

/**
 * A person's hand-back answers once its own writes land (AFK-8908): the
 * place, where its work is moving, and the ops manager's words run once the
 * reply is on its way, since telling can wake a role's session past the
 * door's 15 s and placing reads every product's order.
 */

afterEach(() => vi.restoreAllMocks());

type Heard = { productId: string; type: string; payload: unknown; note: RequestNote | undefined };

/** The ops manager's ear, with no session started: `hang` never ends a tell, as a wake behind adoption can outlast the door. */
function listen(opts: { hang?: boolean } = {}) {
  const heard: Heard[] = [];
  vi.spyOn(roleWakes, "tell").mockImplementation(async (to, say) => {
    const said = (await say(null))!;
    heard.push({ productId: to.roleOf.productId, type: said.event.type, payload: said.event.payload, note: requestNote() });
    if (opts.hang) await new Promise(() => {});
    return { told: true } as never;
  });
  return heard;
}

async function anAsk() {
  const product = await createProduct(`Hand back ${Math.random()}`);
  await setProductRole(product.id, "ops_manager", true);
  const work = await createTodo(product.id, "work", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "Stripe test key",
    body: "",
    action: "mint a test-mode restricted key",
    check: null,
    filedBy: { creator: "agent" },
    forTodos: [work.ref],
  });
  await queue([work.id]);
  return { product, work, hold };
}

const press = (id: string) =>
  POST(
    new Request("http://afk.test/x", {
      method: "POST",
      headers: { "content-type": "application/json", [PERSON_HEADER]: "loopback" },
      body: JSON.stringify({ reason: "an agent can mint it" }),
    }),
    { params: Promise.resolve({ id }) },
  );

const inOrder = async (t: { id: string; productId: string }) => (await readOrders()).byProduct.get(t.productId)!.inOrder.has(t.id);

describe("a hand-back press replies before it places and tells", () => {
  it("answers with its writes landed however long the tell waits, then places it and tells the ops manager outside the request", async () => {
    const heard = listen({ hang: true });
    const { hold } = await anAsk();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    const began = Date.now();
    const res = await withRequestNote(note, () => press(hold.id));
    expect(Date.now() - began).toBeLessThan(15_000);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { todo: { hold: unknown } }).todo.hold).toBeNull();
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    expect(heard[0]).toMatchObject({ type: "ask_handed_back", payload: { todo: hold.ref }, note: undefined });
    expect(await inOrder(hold)).toBe(true);
  });

  /* AFK-12885: until then a need closed as won't do refused this place, and the hold stayed out of the order. */
  it("places a hold whose own need is closed as won't do, and tells the ops manager", async () => {
    const heard = listen();
    const { product, hold } = await anAsk();
    const dropped = await createTodo(product.id, "dropped", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, hold.id, dropped.ref);
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    const res = await press(hold.id);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    expect(heard[0]).toMatchObject({ type: "ask_handed_back", note: undefined });
    await vi.waitFor(async () => expect(await inOrder(hold)).toBe(true));
    expect(await getTodo(dropped.id)).toMatchObject({ state: "closed", outcome: "wont_do" });
  });

  it("answers, logs a place that failed and still tells the ops manager", async () => {
    const heard = listen();
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    const { hold } = await anAsk();
    placing.fail = "the store went away";
    try {
      const res = await press(hold.id);
      expect(res.status).toBe(200);
      expect((await getTodo(hold.id))!.hold).toBeNull();
      await vi.waitFor(() => expect(heard).toHaveLength(1));
      expect(heard[0]).toMatchObject({ type: "ask_handed_back", note: undefined });
      expect(await inOrder(hold)).toBe(false);
      expect(errors.mock.calls.filter(([from]) => from === "hand-back").map(([, line]) => line)).toEqual([`${hold.ref} was handed back but not placed: the store went away`]);
    } finally {
      placing.fail = null;
      errors.mockRestore();
    }
  });

  it("leaves the words owed where the press's rest never runs, for the owed words sweep to say", async () => {
    const { product, hold } = await anAsk();
    const heard = listen();
    await handBack(hold.ref, "user", "an agent can mint it");
    expect(heard).toEqual([]);
    await sweepRoleWords(Date.now() + ROLE_WORDS_SETTLE_MS + 1_000);
    expect(heard.filter((h) => h.productId === product.id)).toEqual([
      expect.objectContaining({ type: "ask_handed_back", payload: expect.objectContaining({ todo: hold.ref }) }),
    ]);
  });
});

describe("a click op is never sent as work (AFK-10220)", () => {
  it("refuses an ask carrying a click op with 409, naming Can't do this… and Won't do…, and leaves it an open ask", async () => {
    const product = await createProduct(`Hand back click op ${Math.random()}`);
    const work = await createTodo(product.id, "work", BY_HUMAN);
    const { hold } = await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Make the fixture App",
      body: "",
      action: null,
      check: null,
      working: { wall: "not_invited", platform: "GitHub", why: "GitHub makes Apps only from its dashboard", tried: "https://docs.github.com/en/rest/apps" },
      steps: [{ text: "Press **New GitHub App**." }],
      clickOp: {
        effect: "The fixture App exists.",
        reach: "the fixture organisation",
        undo: "Delete the App",
        platform: "GitHub",
        account: "fixture-bot",
        hosts: [],
        signIn: { kind: "screen" },
        keeps: [],
        uses: [],
        approvers: "production",
        approved: null,
      },
      filedBy: { creator: "agent" },
      forTodos: [work.ref],
    });
    const res = await press(hold.id);
    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error).toContain("Can't do this…");
    expect(error).toContain("Won't do…");
    expect(await getTodo(hold.id)).toMatchObject({ state: "open", hold: "ask" });
  });
});
