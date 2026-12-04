import { beforeEach, describe, expect, it } from "vitest";
import { draftAmendment } from "@/lib/store/bound/amendments";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct, setAskSteps, setAskWorking, setTodoHold } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type InboxPayload, type LeanInboxItem, type LeanInboxPayload } from "@/lib/domain/activity";
import { type TodoPane } from "@/lib/domain/route-contracts";
import { BY_HUMAN } from "@/lib/domain/todos";
import { GET as todoGET } from "../todos/[id]/route";
import { forgetReads } from "@/lib/read-memo";
import { GET } from "./route";

/**
 * The lean Inbox (AFK-2116): an amendment's item carries which amendment it
 * is and an ask's when it was raised, whatever the size of the edit or the
 * ask, and each pane reads the rest as it opens. A tab on the release before
 * asks without `items=lean`, and still reads every field.
 */
const read = async <P>(query: string): Promise<P> => (await (await GET(new Request(`http://x/api/inbox${query}`))).json()) as P;
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
/** What a row's own words add to an item's size: its title, subject and snippet. */
const words = (i: LeanInboxItem) => bytes([i.title, i.subject, i.snippet]);
const text = (size: number, seed: string) => `${seed} `.repeat(Math.ceil(size / (seed.length + 1))).slice(0, size);

describe("GET /api/inbox?items=lean (AFK-2116)", () => {
  // Each case seeds its own items: none reads the Inbox a case before it settled (AFK-9105).
  beforeEach(forgetReads);

  it("sends an amendment's id and document, and none of its edit, why or writes, however big", async () => {
    const product = await createProduct(`Lean amendments ${Math.random().toString(36).slice(2)}`);
    const ops = await createSession("product", product.id, "Readiness", "ops_manager");
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "## Allowed\n\nsmall.\n\nbig.\n");
    await setDocAccepted(policy.id, true);
    const amend = async (title: string, oldString: string, size: number) => {
      const trust = await createTodo(product.id, title, BY_HUMAN, text(size, "why"));
      return await draftAmendment({
        productId: product.id,
        trustTodoId: trust.id,
        sessionId: ops.id,
        oldString,
        newString: text(size, "policy"),
        replaceAll: false,
      });
    };
    const small = await amend("A small edit", "small.", 1_000);
    const big = await amend("A seventy-kilobyte edit to the policy", "big.", 70_000);

    const lean = await read<LeanInboxPayload>("?items=lean");
    const [s, b] = [small, big].map((a) => lean.items.find((i) => i.key === `amendment:${a.id}`)!);
    expect(s.amendment).toEqual({ id: small.id, document: "ops_manager", newDecision: true });
    expect(b.amendment).toEqual({ id: big.id, document: "ops_manager", newDecision: true });
    expect(Math.abs(bytes(b) - bytes(s))).toBeLessThanOrEqual(Math.abs(words(b) - words(s)) + bytes(big.id) - bytes(small.id));

    // The release before's tab, asking without it, reads the whole edit.
    const whole = await read<InboxPayload>("");
    expect(whole.items.find((i) => i.key === `amendment:${big.id}`)!.amendment).toMatchObject({ newString: big.newString, why: text(70_000, "why") });
  });

  it("sends an ask's raising, and neither its todo nor its reading, however long its steps and body; its pane reads them by ref", async () => {
    const product = await createProduct(`Lean asks ${Math.random().toString(36).slice(2)}`);
    const ask = async (title: string, size: number) => {
      const t = await createTodo(product.id, title, BY_HUMAN, text(size / 2, "body"));
      await setTodoHold(t.id, "ask", null, null);
      await setAskSteps(t.id, [{ text: text(size / 4, "step") }, { text: text(size / 4, "then") }]);
      await setAskWorking(t.id, { wall: "not_invited", platform: "Fixture", why: "only an admin makes the key", tried: "the vault" });
      return t;
    };
    const small = await ask("Make the key", 1_000);
    const big = await ask("Make the key and grant it to the fixture's App", 10_000);

    const lean = await read<LeanInboxPayload>("?items=lean");
    const [s, b] = [small, big].map((t) => lean.items.find((i) => i.key === `ask:${t.id}`)!);
    expect(s.ask).toEqual({ raisedAt: null });
    expect(b.ask).toEqual({ raisedAt: null });
    expect(JSON.stringify(b)).not.toContain("only an admin makes the key");
    expect(Math.abs(bytes(b) - bytes(s))).toBeLessThanOrEqual(Math.abs(words(b) - words(s)));

    // Its pane reads the todo and its reading by the ref the item carries.
    const res = await todoGET(new Request(`http://x/api/todos/${b.ref}`), { params: Promise.resolve({ id: b.ref! }) });
    const pane = (await res.json()) as TodoPane;
    expect(pane.todo).toMatchObject({ id: big.id, body: text(5_000, "body"), askSteps: [{ text: text(2_500, "step") }, { text: text(2_500, "then") }] });
    expect(pane.needs).toBeDefined();

    // The release before's tab still reads the todo with the item.
    const whole = await read<InboxPayload>("");
    expect(whole.items.find((i) => i.key === `ask:${big.id}`)!.ask!.todo).toMatchObject({ id: big.id });
  });
});
