import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCredential, credentialsForSession, getCredential, lapseTodoCredentials, listCredentials } from "@/lib/store/bound/credentials";
import { holdQuestion } from "@/lib/store/bound/deferred-questions";
import { listSettingWrites } from "@/lib/store/bound/people";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import * as files from "../credential-files";
import { writeNewCredential } from "../credential-files";
import { runFixedCheck } from "../ask-check-sweep";
import { productTools } from "../harness-mcp";
import { strictSchema, type TextTool } from "../harness-tool";
import { OWN_TODO_ROUTE, credentialReachTools } from "./credential-reach";
import { OPS_POLICY_PEOPLE_RULE, OPS_SOURCING_CLAUSE, opsSourcingClause, rolePreamble } from "../preambles";
import { ROLE_COPY } from "../role-copy";
import { CLICK_OPS_ON_FACTS } from "../click-op-platforms";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("../requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("../requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * AFK-7275: the ops manager adds the asking Do's todo to a key's row, takes
 * todos off it and retires it, inside the bounds the Security standard's
 * *A key's reach moved between todos* sets, each refusal in code.
 */

const SECRET = "sk-never-shown-7275";
const QUESTION = "Let SCALEWAY_SECRET_KEY reach this todo, which rents the Mac?";
const REACHES = { what: "Scaleway project afk-mac-spike, outside the ladder", delivered_environment: false };

async function board() {
  const product = await createProduct(`Reach ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  const held = await createTodo(product.id, "Rent the stopgap Mac", BY_HUMAN);
  const asking = await createTodo(product.id, "Move the Mac to an M4", BY_HUMAN);
  const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
  const doSession = await createSession("todo", asking.id, "Do", "do");
  const dir = mkdtempSync(path.join(tmpdir(), "afk-reach-"));
  const file = writeNewCredential(product.slug, "SCALEWAY_SECRET_KEY", SECRET, dir);
  const key = await createCredential({ productId: product.id }, "SCALEWAY_SECRET_KEY", ["do"], file, [held.id]);
  const tool = credentialReachTools(product.id, ops.id)[0] as TextTool;
  const call = async (args: Record<string, unknown>) => JSON.parse(await tool.run(args as never)) as Record<string, unknown>;
  const route = async (question = QUESTION, asker = doSession.id, todoRef = asking.ref, to = ops.id) =>
    await appendSessionEvent(to, "questions_routed", { todo: todoRef, questions: [question], asker });
  return { product, held, asking, ops, doSession, key, file, tool, call, route };
}

const writesFor = async (productId: string) => (await listSettingWrites(500)).filter((w) => w.scope === `product:${productId}`);

describe("credential_reach", () => {
  it("is served to every product's ops manager, and to no other seat", async () => {
    const w = await board();
    expect((await productTools(w.product.id, w.ops.id)).map((t) => t.name)).toContain("credential_reach");
    const other = await createProduct(`Other ${Math.random()}`);
    await setProductRole(other.id, "ops_manager", true);
    const otherOps = await createSession("product", other.id, "Ops manager", "ops_manager");
    expect((await productTools(other.id, otherOps.id)).map((t) => t.name)).toContain("credential_reach");
    const tech = await createSession("product", w.product.id, "Tech lead", "tech_lead");
    expect((await productTools(w.product.id, tech.id)).map((t) => t.name)).not.toContain("credential_reach");
    expect((await productTools(w.product.id, w.doSession.id, w.asking.id)).map((t) => t.name)).not.toContain("credential_reach");
  });

  it("lists the rows it may act on, with their todos, and never a value or a path", async () => {
    const w = await board();
    await createCredential({ productId: w.product.id }, "EVERY_DO_KEY", ["do"], writeNewCredential(w.product.slug, "EVERY_DO_KEY", SECRET, path.dirname(w.file)));
    const text = await w.tool.run({ action: "list" } as never);
    expect(JSON.parse(text)).toEqual({
      credentials: [{ id: w.key.id, variable: "SCALEWAY_SECRET_KEY", jobs: ["do"], todos: [{ ref: w.held.ref, state: "open" }] }],
      personsSettings: ["EVERY_DO_KEY"],
    });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(w.file);
  });

  it("adds the asking Do's todo, records the call with no person, and hands its next spawn the key", async () => {
    const w = await board();
    await w.route();
    const out = await w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES });
    expect(out).toMatchObject({ added: w.asking.ref, todos: [w.held.ref, w.asking.ref] });
    expect((await getCredential(w.key.id))!.todos).toEqual([w.held.id, w.asking.id]);
    expect((await getCredential(w.key.id))!.jobs).toEqual(["do"]);
    const handed = await credentialsForSession(w.doSession.id);
    expect(handed?.credentials.map((c) => c.id)).toEqual([w.key.id]);

    const [write] = await writesFor(w.product.id);
    expect(write).toMatchObject({ person: null, what: "product.credential.update" });
    expect(write.value).toEqual({
      by: { session: w.ops.id, job: "ops_manager" },
      id: w.key.id,
      envVar: "SCALEWAY_SECRET_KEY",
      action: "add",
      question: { todo: w.asking.ref, text: QUESTION, askers: [w.doSession.id] },
      reaches: REACHES,
      todosBefore: [w.held.ref],
      todosAfter: [w.held.ref, w.asking.ref],
    });
  });

  it("takes a question held for the ops manager as one routed to it", async () => {
    const w = await board();
    await holdQuestion({ productId: w.product.id, todoId: w.asking.id, sessionId: w.doSession.id, question: QUESTION, header: null, multiSelect: false, options: [{ label: "Yes" }, { label: "No" }], canvasUrl: null, design: null, image: null, heldFor: "ops_manager", heldOn: null } as never);
    await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).resolves.toMatchObject({ added: w.asking.ref });
  });

  describe("refuses add", () => {
    it("for a question nobody routed, or worded otherwise than it was routed", async () => {
      const w = await board();
      const add = { action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES };
      await expect(w.call(add)).rejects.toThrow(/no Do on .* put that question to this product's ops manager/);
      await w.route();
      await expect(w.call({ ...add, question: "Let it reach this todo?" })).rejects.toThrow(/put that question/);
      expect((await getCredential(w.key.id))!.todos).toEqual([w.held.id]);
    });

    it("for a todo the ops manager chose itself: a question its Do never asked about that todo", async () => {
      const w = await board();
      const chosen = await createTodo(w.product.id, "Some other work", BY_HUMAN);
      await createSession("todo", chosen.id, "Do", "do");
      await w.route();
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: chosen.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/put that question/);
    });

    it("for a question whose asker is no Do on that todo", async () => {
      const w = await board();
      const explorer = await createSession("product", w.product.id, "Exploration");
      const otherDo = await createSession("todo", w.held.id, "Do", "do");
      await w.route(QUESTION, explorer.id);
      await w.route(QUESTION, otherDo.id);
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/put that question/);
    });

    it("for a question routed to another role, or written before the route carried its asker", async () => {
      const w = await board();
      const tech = await createSession("product", w.product.id, "Tech lead", "tech_lead");
      await w.route(QUESTION, w.doSession.id, w.asking.ref, tech.id);
      await appendSessionEvent(w.ops.id, "questions_routed", { todo: w.asking.ref, questions: [QUESTION] });
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/put that question/);
    });

    it("for a question routed to another product's ops manager", async () => {
      const w = await board();
      const other = await createProduct(`Other ${Math.random()}`);
      const otherOps = await createSession("product", other.id, "Ops manager", "ops_manager");
      await w.route(QUESTION, w.doSession.id, w.asking.ref, otherOps.id);
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/put that question/);
    });

    it("for the ops manager's own todo", async () => {
      const w = await board();
      const own = await createTodo(w.product.id, "Rotate the Scaleway key", { creator: "agent", sessionId: w.ops.id });
      const ownDo = await createSession("todo", own.id, "Do", "do");
      await w.route(QUESTION, ownDo.id, own.ref);
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: own.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(`${own.ref} is the ops manager's own: a key goes only to a todo whose Do asked for it, never to one you filed or a hold. ${OWN_TODO_ROUTE}`);
    });

    it("for a closed todo", async () => {
      const w = await board();
      await w.route();
      await setTodoState(BY_PLATFORM, w.asking.id, "closed", "done");
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/is closed/);
    });
  });

  describe("refuses, whatever the action", () => {
    it("a key that reaches a delivered environment, and a call that doesn't say what it reaches", async () => {
      const w = await board();
      await w.route();
      const add = { action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION };
      await expect(w.call({ ...add, reaches: { what: "the stg hub's database", delivered_environment: true } })).rejects.toThrow(/delivered environment .* stays a person's setting/);
      await expect(w.call(add)).rejects.toThrow(/say what the key reaches/);
      await expect(w.call({ action: "retire", variable: "SCALEWAY_SECRET_KEY", reaches: { what: "prd", delivered_environment: true } })).rejects.toThrow(/delivered environment/);
    });

    it("a credential of another product, by variable or by id, and the client's own", async () => {
      const w = await board();
      const other = await createProduct(`Other ${Math.random()}`);
      const theirs = await createCredential({ productId: other.id }, "THEIR_KEY", ["do"], writeNewCredential(other.slug, "THEIR_KEY", SECRET, path.dirname(w.file)), [(await createTodo(other.id, "Theirs", BY_HUMAN)).id]);
      await expect(w.call({ action: "retire", variable: "THEIR_KEY", reaches: REACHES })).rejects.toThrow(/not on this product's Credentials card/);
      await expect(w.call({ action: "retire", credential_id: theirs.id, reaches: REACHES })).rejects.toThrow(/on this product/);
      await createCredential({ clientId: w.product.clientId }, "CLIENT_KEY", ["do"], writeNewCredential(w.product.slug, "CLIENT_KEY", SECRET, path.dirname(w.file)));
      await expect(w.call({ action: "retire", variable: "CLIENT_KEY", reaches: REACHES })).rejects.toThrow(/the client's credential/);
      expect(await getCredential(theirs.id)).not.toBeNull();
    });

    it("a row that names no todos", async () => {
      const w = await board();
      await createCredential({ productId: w.product.id }, "EVERY_DO_KEY", ["do"], writeNewCredential(w.product.slug, "EVERY_DO_KEY", SECRET, path.dirname(w.file)));
      await w.route(QUESTION.replace("SCALEWAY_SECRET_KEY", "EVERY_DO_KEY"));
      await expect(
        w.call({ action: "add", variable: "EVERY_DO_KEY", todo: w.asking.ref, question: QUESTION.replace("SCALEWAY_SECRET_KEY", "EVERY_DO_KEY"), reaches: REACHES }),
      ).rejects.toThrow(/names no todos/);
      await expect(w.call({ action: "retire", variable: "EVERY_DO_KEY", reaches: REACHES })).rejects.toThrow(/names no todos/);
    });

    it("a todo of another product", async () => {
      const w = await board();
      const other = await createProduct(`Other ${Math.random()}`);
      const theirs = await createTodo(other.id, "Theirs", BY_HUMAN);
      await expect(w.call({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [theirs.ref], reaches: REACHES })).rejects.toThrow(/another product's todo/);
      await w.route(QUESTION, w.doSession.id, theirs.ref);
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: theirs.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/another product's todo/);
    });

    it("any change to jobs, content or scope: its schema has no such field and refuses one", async () => {
      const w = await board();
      const schema = strictSchema(w.tool.schema);
      const base = { action: "retire", variable: "SCALEWAY_SECRET_KEY", reaches: REACHES };
      expect(schema.safeParse(base).success).toBe(true);
      for (const extra of [{ jobs: ["do", "verify"] }, { content: "new" }, { scope: "client" }, { client_id: w.product.clientId }]) {
        expect(schema.safeParse({ ...base, ...extra }).success).toBe(false);
      }
    });
  });

  describe("remove and retire", () => {
    it("remove takes todos off the same row and leaves its jobs as they were", async () => {
      const w = await board();
      await w.route();
      await w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES });
      expect(await w.call({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [w.held.ref], reaches: REACHES })).toMatchObject({ removed: [w.held.ref], todos: [w.asking.ref] });
      expect(await getCredential(w.key.id)).toMatchObject({ jobs: ["do"], todos: [w.asking.id] });
      await expect(w.call({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [w.held.ref], reaches: REACHES })).rejects.toThrow(/is not on SCALEWAY_SECRET_KEY's row/);
      const [last] = await writesFor(w.product.id);
      expect(last.value).toMatchObject({ action: "remove", todosBefore: [w.held.ref, w.asking.ref], todosAfter: [w.asking.ref], reaches: REACHES });
    });

    it("removing the last todo is refused while it is open, so no row is left naming none", async () => {
      const w = await board();
      await expect(w.call({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [w.held.ref], reaches: REACHES })).rejects.toThrow(/still names open/);
      expect((await getCredential(w.key.id))!.todos).toEqual([w.held.id]);
      expect(existsSync(w.file)).toBe(true);
    });

    it("removing the last todo retires the row and its file once every todo it names has closed", async () => {
      const w = await board();
      await setTodoState(BY_PLATFORM, w.held.id, "closed", "done");
      expect(await w.call({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [w.held.ref], reaches: REACHES })).toMatchObject({ retired: "SCALEWAY_SECRET_KEY", todosBefore: [w.held.ref] });
      expect(await getCredential(w.key.id)).toBeNull();
      expect(existsSync(w.file)).toBe(false);
      const [write] = await writesFor(w.product.id);
      expect(write).toMatchObject({ person: null, what: "product.credential.remove" });
      expect(write.value).toMatchObject({ by: { session: w.ops.id }, action: "remove", reaches: REACHES, todosBefore: [w.held.ref], todosAfter: [] });
    });

    it("retire removes the row once every todo it names is closed, and is refused before", async () => {
      const w = await board();
      await w.route();
      await w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES });
      await setTodoState(BY_PLATFORM, w.held.id, "closed", "done");
      await expect(w.call({ action: "retire", variable: "SCALEWAY_SECRET_KEY", reaches: REACHES })).rejects.toThrow(new RegExp(`still names open ${w.asking.ref}`));
      await setTodoState(BY_PLATFORM, w.asking.id, "closed", "done");
      expect(await w.call({ action: "retire", variable: "SCALEWAY_SECRET_KEY", reaches: REACHES })).toMatchObject({ retired: "SCALEWAY_SECRET_KEY" });
      expect(await listCredentials(w.product.id)).toEqual([]);
      expect(existsSync(w.file)).toBe(false);
    });
  });

  describe("a row afk retired at its last todo's close (AFK-11139)", () => {
    it("lists it as retired, refuses add and remove on it, and lets retire remove it", async () => {
      const w = await board();
      await setTodoState(BY_PLATFORM, w.held.id, "closed", "done");
      await lapseTodoCredentials(w.held.id);
      const listed = JSON.parse(await w.tool.run({ action: "list" } as never));
      expect(listed.credentials).toEqual([expect.objectContaining({ id: w.key.id, todos: [{ ref: w.held.ref, state: "closed" }], retired: expect.any(String) })]);
      await w.route();
      await expect(w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).rejects.toThrow(/was retired/);
      await expect(w.call({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [w.held.ref], reaches: REACHES })).rejects.toThrow(/was retired/);
      expect(await w.call({ action: "retire", variable: "SCALEWAY_SECRET_KEY", reaches: REACHES })).toMatchObject({ retired: "SCALEWAY_SECRET_KEY" });
      expect(await getCredential(w.key.id)).toBeNull();
    });

    it("gives way to a live row of the same key beside it", async () => {
      const w = await board();
      await setTodoState(BY_PLATFORM, w.held.id, "closed", "done");
      await lapseTodoCredentials(w.held.id);
      const third = await createTodo(w.product.id, "Rent the next Mac", BY_HUMAN);
      const fresh = await createCredential({ productId: w.product.id }, "SCALEWAY_SECRET_KEY", ["do"], writeNewCredential(w.product.slug, "SCALEWAY_SECRET_KEY", SECRET, path.dirname(w.file)), [third.id]);
      await w.route();
      expect(await w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES })).toMatchObject({ added: w.asking.ref });
      expect((await getCredential(fresh.id))!.todos).toEqual([third.id, w.asking.id]);
      expect((await getCredential(w.key.id))!.todos).toEqual([w.held.id]);
    });
  });

  it("never reads the value: no call reads it, and neither an answer nor the record holds it", async () => {
    const w = await board();
    const readers = [vi.spyOn(files, "readCredentialValuesAsJob"), vi.spyOn(files, "readPastedCredential")];
    await w.route();
    const answers = [
      await w.tool.run({ action: "list" } as never),
      await w.tool.run({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES } as never),
      await w.tool.run({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [w.held.ref], reaches: REACHES } as never),
    ];
    await setTodoState(BY_PLATFORM, w.asking.id, "closed", "done");
    answers.push(await w.tool.run({ action: "retire", variable: "SCALEWAY_SECRET_KEY", reaches: REACHES } as never));
    for (const spy of readers) expect(spy).not.toHaveBeenCalled();
    for (const text of answers) expect(text).not.toContain(SECRET);
    expect(JSON.stringify((await writesFor(w.product.id)).map((x) => x.value))).not.toContain(SECRET);
    for (const spy of readers) spy.mockRestore();
  });

  describe("the wait it lifts", () => {
    it("keeps a Do waiting on the credential while the row names another todo, and lifts it once its own is added", async () => {
      const w = await board();
      const check = { kind: "credential" as const, scope: "product" as const, name: "SCALEWAY_SECRET_KEY" };
      const waiting = (await getTodo(w.asking.id))!;
      expect(await runFixedCheck(waiting, check)).toEqual({ passed: false });
      await w.route();
      await w.call({ action: "add", variable: "SCALEWAY_SECRET_KEY", todo: w.asking.ref, question: QUESTION, reaches: REACHES });
      expect(await runFixedCheck(waiting, check)).toEqual({ passed: true });
    });

    it("lifts on a row that names no todos only where it reaches a Do", async () => {
      const w = await board();
      const waiting = (await getTodo(w.asking.id))!;
      await createCredential({ productId: w.product.id }, "OPS_ONLY", ["ops_manager"], writeNewCredential(w.product.slug, "OPS_ONLY", SECRET, path.dirname(w.file)));
      expect(await runFixedCheck(waiting, { kind: "credential", scope: "product", name: "OPS_ONLY" })).toEqual({ passed: false });
      await createCredential({ productId: w.product.id }, "EVERY_DO", ["do", "verify"], writeNewCredential(w.product.slug, "EVERY_DO", SECRET, path.dirname(w.file)));
      expect(await runFixedCheck(waiting, { kind: "credential", scope: "product", name: "EVERY_DO" })).toEqual({ passed: true });
    });

    it("leaves an ask's own check as it was: the variable on the card is enough with no paste slot", async () => {
      const w = await board();
      const ask = { ...(await getTodo(w.asking.id))!, hold: "ask" as const, askSteps: null, holdAction: null };
      expect(await runFixedCheck(ask, { kind: "credential", scope: "product", name: "SCALEWAY_SECRET_KEY" })).toEqual({ passed: true });
    });
  });

  describe("the ops manager's brief", () => {
    const RULE = /A Do's ask for a key already on this product's Credentials card is no ask: `add` its todo to the key's row with credential_reach \(`list` reads the card\), and tell the Do to wait on the credential, which lifts once the row names its todo\./;
    const DELIVERED = /only where the row already names a todo, the key reaches no delivered environment \(a stg, a prd or an infrastructure workspace; the AWS rehearsal isn't one\),/;
    // AFK-12652: the third bound `add` keeps, and where a refused move goes.
    const OWN = "and the todo is neither one you filed nor a hold (an ask, a trust todo or a linked issue), which `add` refuses whoever asks. Any other change to a key's reach stays a person's setting on Settings: file it as an ask whose step is the key's Change reach on Settings";

    it("says to answer with credential_reach and a wait, never an ask, and never to move a key that reaches a delivered environment", () => {
      expect(OPS_SOURCING_CLAUSE).toMatch(RULE);
      expect(OPS_SOURCING_CLAUSE).toMatch(DELIVERED);
    });

    it("says `add` refuses a todo the ops manager filed or holds, and routes that move to a person's Change reach (AFK-12652)", () => {
      expect(OPS_SOURCING_CLAUSE).toContain(`${OWN}, never trying \`add\` first. Otherwise an ask is for a key that doesn't exist yet.`);
      expect(opsSourcingClause(CLICK_OPS_ON_FACTS)).toContain(`${OWN}, or a click op on Settings that changes the key's reach, never trying \`add\` first.`);
      expect(OPS_SOURCING_CLAUSE).not.toContain("a click op on Settings that changes the key's reach");
    });

    it("renders it in the ops manager's briefing, on a hub and off one, and the tool among those it is told it holds", () => {
      for (const extra of [OPS_SOURCING_CLAUSE, `${OPS_SOURCING_CLAUSE} ${OPS_POLICY_PEOPLE_RULE}`]) {
        const text = rolePreamble({ basePreamble: "", role: ROLE_COPY.ops_manager, served: new Set(["credential_reach", "file_ask"]), extra });
        expect(text).toMatch(RULE);
        expect(text).toMatch(DELIVERED);
        expect(text).toContain("credential_reach");
      }
      expect(ROLE_COPY.ops_manager.extraTools).toContain("credential_reach");
    });
  });
});
