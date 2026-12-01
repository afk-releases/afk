import { BY_PLATFORM } from "../domain/todos";
import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/**
 * People and who did what (AFK-1036): a person is an issuer and a subject,
 * and every act a person does records their id and their name then. Run on
 * both stores, as every store test is.
 */

let n = 0;
const issuer = () => `https://idp-${++n}.example`;

describe("people", () => {
  it("makes one person per identity, and two identities two people", async () => {
    const store = openStore(TEST_DB);
    const iss = issuer();
    const ada = await store.signInPerson({ issuer: iss, subject: "ada", name: "Ada", email: "ada@example.com" });
    const ben = await store.signInPerson({ issuer: iss, subject: "ben", name: "Ada", email: "ada@example.com" });
    expect(ben.id).not.toBe(ada.id);
    // The same subject at another issuer is someone else too.
    const elsewhere = await store.signInPerson({ issuer: issuer(), subject: "ada", name: "Ada" });
    expect(elsewhere.id).not.toBe(ada.id);
  });

  it("finds a person again by their identity, with the name and email their sign-in carries", async () => {
    const store = openStore(TEST_DB);
    const iss = issuer();
    const first = await store.signInPerson({ issuer: iss, subject: "ada", name: "Ada", email: "ada@example.com" });
    const again = await store.signInPerson({ issuer: iss, subject: "ada", name: "Ada Lovelace" });
    expect(again).toMatchObject({ id: first.id, name: "Ada Lovelace", email: "ada@example.com" });
    expect((await store.personByIdentity(iss, "ada"))!.id).toBe(first.id);
    expect(await store.personByIdentity(iss, "nobody")).toBeNull();
  });

  it("links another identity to a person, and never takes one that is someone else's", async () => {
    const store = openStore(TEST_DB);
    const iss = issuer();
    const me = await store.signInPerson({ issuer: "tailnet", subject: `me-${n}@github`, name: "Me" });
    await store.linkIdentity(me.id, iss, "entra-oid");
    expect((await store.personByIdentity(iss, "entra-oid"))!.id).toBe(me.id);
    expect((await store.personIdentities(me.id)).map((i) => i.issuer).sort()).toEqual([iss, "tailnet"].sort());
    const other = await store.signInPerson({ issuer: iss, subject: "other", name: "Other" });
    await expect(Promise.resolve().then(() => store.linkIdentity(me.id, iss, "other"))).rejects.toThrow(/already Other's/);
    expect((await store.personByIdentity(iss, "other"))!.id).toBe(other.id);
  });
});

describe("every act records its person", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const ada = await store.signInPerson({ issuer: issuer(), subject: "ada", name: "Ada" });
    const by = { id: ada.id, name: ada.name };
    const product = await store.createProduct(`acts ${n}`);
    return { store, by, product };
  }

  it("a todo filed by hand, closed, reopened, and an ask handed back", async () => {
    const { store, by, product } = await board();
    const todo = await store.createTodo(product.id, "Filed by hand", { creator: "human", person: by });
    expect((await store.todoPeople(todo.id))!.creator).toEqual(by);
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done", "user", by);
    expect((await store.todoPeople(todo.ref))!.closedBy).toEqual(by);
    await store.setTodoState(BY_PLATFORM, todo.id, "open");
    expect((await store.todoPeople(todo.id))!.closedBy).toBeNull();
    const ask = await store.createTodo(product.id, "An ask", { creator: "agent" });
    await store.setTodoHold(ask.id, "ask", "Make a key", null);
    await store.handBackAsk(BY_PLATFORM, ask.id, "user", "An agent can do it.", by);
    expect((await store.todoPeople(ask.id))!.handedBackBy).toEqual(by);
  });

  it("a stored answer", async () => {
    const { store, by, product } = await board();
    const todo = await store.createTodo(product.id, "Asks", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do", "do");
    const q = await store.deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Which?", options: [{ label: "a" }] });
    const answered = await store.answerDeferredQuestion(q.id, ["a"], null, `person:${by.id}`, by);
    expect(answered).toMatchObject({ person: `person:${by.id}`, answeredBy: by });
  });

  it("a slide answered on the stage", async () => {
    const { store, by, product } = await board();
    const deck = await store.createDeck(product.id);
    const slide = await store.addSlide(deck.id, { kind: "journey", title: "A", line: "a" });
    expect((await store.answerOpenSlide(slide.id, "accepted", null, by))!.answeredBy).toEqual(by);
  });

  it("an amendment accepted or declined, and the policy it accepted", async () => {
    const { store, by, product } = await board();
    const ops = await store.createSession("product", product.id, "Ops", "ops_manager");
    const policy = await store.createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs.\n");
    await store.setDocAccepted(policy.id, true);
    const draft = async (title: string) => {
      const trust = await store.createTodo(product.id, title, { creator: "human" });
      return await store.draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: ops.id, oldString: "logs", newString: "logs and get", replaceAll: false });
    };
    const declined = await store.settleAmendment((await draft("Decline")).id, "rejected", "no", by);
    expect(declined!.answeredBy).toEqual(by);
    const accepted = await store.acceptAmendment(
      (await draft("Accept")).id,
      null,
      (p) => ({ content: p!.content.replace("logs", "logs and get") }),
      by,
    );
    expect(accepted!.answeredBy).toEqual(by);
  });

  it("a design share made and revoked", async () => {
    const { store, by, product } = await board();
    const { design } = await store.publishDesign({
      owner: { productId: product.id },
      manifest: { title: "D", boards: [{ file: "a.html", title: "A", frame: "desk", w: 10, h: 10 }], notes: [] },
      files: [],
      note: "x",
      sessionId: null,
    });
    const share = await store.createDesignShare(design.id, 1, new Date(Date.now() + 86_400_000).toISOString(), by);
    expect(share.createdBy).toEqual(by);
    await store.revokeDesignShare(share.id, by);
    expect((await store.getDesignShare({ id: share.id }))!.revokedBy).toEqual(by);
  });

  it("a settings write", async () => {
    const { store, by, product } = await board();
    await store.recordSettingWrite({ person: by, scope: `product:${product.id}`, what: "product.spend-ceiling", value: { capUsd: 50 } });
    const [last] = (await store.listSettingWrites(500)).filter((w) => w.scope === `product:${product.id}`);
    expect(last).toMatchObject({ person: by, what: "product.spend-ceiling", value: { capUsd: 50 } });
  });
});
