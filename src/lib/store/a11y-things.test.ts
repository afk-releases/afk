import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";

const manifest = (title: string) => ({
  title,
  boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }],
  notes: [],
});

// Apart by a few milliseconds, so which is oldest never rests on a tie.
const tick = () => new Promise((r) => setTimeout(r, 5));

/**
 * What the accessibility check reads afk's pages of one thing at (AFK-2573):
 * the oldest of each on the product, so every install reads the same one.
 */
describe("the things the accessibility check reads at", () => {
  it("is the oldest of each on the product, never another product's, and none where it holds none", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const client = await store.createClient("Acme");
    const product = await store.createProduct("Widget", { clientId: client.id });
    const other = await store.createProduct("Gadget", { clientId: client.id });
    expect(await store.a11yThingsOf(product.id)).toEqual({
      client: (await store.getClient(client.id))!.slug,
      todo: null,
      session: null,
      design: null,
      designBoard: null,
      landing: null,
      doc: null,
      epic: null,
      card: null,
      attached: null,
      attachedTo: null,
      journey: null,
      exploration: null,
      kept: null,
      keptBy: null,
      unmanaged: null,
      team: null,
      inbox: {},
    });

    await store.publishDesign({ owner: { productId: other.id }, manifest: manifest("Theirs"), files: [], note: "x", sessionId: null });
    expect((await store.a11yThingsOf(product.id)).design).toBeNull();

    await store.createTodo(other.id, "elsewhere", BY_HUMAN);
    await tick();
    const first = await store.createTodo(product.id, "first", BY_HUMAN);
    await tick();
    const second = await store.createTodo(product.id, "second", BY_HUMAN);
    await store.createSession("product", product.id, "an exploration");
    const doSession = await store.createSession("todo", second.id, "Do", "do");
    await store.createSession("todo", first.id, "Do later", "do");
    const doc = await store.createDoc({ productId: product.id }, "Overview", "words");
    await tick();
    await store.createDoc({ productId: product.id }, "Later", "words");
    await store.createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "words");
    const { design } = await store.publishDesign({ owner: { todoId: first.id }, manifest: manifest("Board"), files: [], note: "x", sessionId: null });
    await store.addJourney({ productId: other.id, title: "Theirs", roles: ["Guest"], why: "Not this product's." });
    const journey = await store.addJourney({ productId: product.id, title: "Ours", roles: ["Guest"], why: "This product's." });
    await tick();
    await store.addJourney({ productId: product.id, title: "Later", roles: ["Guest"], why: "Newer." });
    // A landing's page is read at the product's oldest landing (AFK-4952).
    const land = (productId: string, ref: string) => store.createLanding({ productId, repoName: "app", sessionId: null, ref, branch: "b", headSha: "a".repeat(40) });
    await land(other.id, "elsewhere");
    await tick();
    const landing = await land(product.id, first.ref);
    await tick();
    await land(product.id, second.ref);

    expect(await store.a11yThingsOf(product.id)).toMatchObject({ todo: first.ref, session: doSession.id, design: design.id, designBoard: "a.html", doc: doc.id, journey: journey.ref, landing: landing.id });
  });

  it("reads an unmanaged product's Overview at the oldest on the product's client, never another client's (AFK-2658)", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const client = await store.createClient("Teams");
    const product = await store.createProduct("Ours", { clientId: client.id });
    const elsewhere = await store.createClient("Elsewhere");
    await store.createProduct("Theirs elsewhere", { clientId: elsewhere.id, managed: false });
    expect((await store.a11yThingsOf(product.id)).unmanaged).toBeNull();
    const first = await store.createProduct("First team's", { clientId: client.id, managed: false });
    await tick();
    await store.createProduct("Second team's", { clientId: client.id, managed: false });
    expect((await store.a11yThingsOf(product.id)).unmanaged).toBe(first.slug);
  });

  // AFK-14294: a team's record is read at the first of the client's teams by name.
  it("reads a team's record at the first of the product's client's teams by name, never another client's", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const client = await store.createClient(`Teamed ${Math.random()}`);
    const product = await store.createProduct(`Teamed product ${Math.random()}`, { clientId: client.id });
    const elsewhere = await store.createClient(`Teamed elsewhere ${Math.random()}`);
    const base = { people: [], holderPersonId: null, productIds: [], by: null };
    await store.createTeam({ ...base, clientId: elsewhere.id, name: "A team elsewhere" });
    expect((await store.a11yThingsOf(product.id)).team).toBeNull();
    await store.createTeam({ ...base, clientId: client.id, name: "Payments platform" });
    const first = await store.createTeam({ ...base, clientId: client.id, name: "Identity and access" });
    expect((await store.a11yThingsOf(product.id)).team).toBe(first.id);
  });

  it("reads the panes a link opens at the oldest of each on the product (AFK-2794)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const client = await store.createClient("Panes");
    const product = await store.createProduct("Paned", { clientId: client.id });
    const other = await store.createProduct("Elsewhere", { clientId: client.id });
    await store.createEpic({ productId: other.id, title: "Theirs" });
    // Another client's epic, older than the product's own and holding one of its todos (AFK-2848).
    const elsewhere = await store.createClient("Elsewhere");
    const foreign = await store.createProduct("Foreign", { clientId: elsewhere.id });
    const foreignEpic = await store.createEpic({ productId: foreign.id, title: "Another client's" });
    await store.setTodoEpic(BY_PLATFORM, (await store.createTodo(product.id, "held elsewhere", BY_HUMAN)).id, foreignEpic.id);
    await store.createSession("product", other.id, "their exploration");
    await tick();
    const epic = await store.createEpic({ productId: product.id, title: "First" });
    await tick();
    await store.createEpic({ productId: product.id, title: "Second" });
    const [a, b] = [await store.createTodo(product.id, "a", BY_HUMAN), await store.createTodo(product.id, "b", BY_HUMAN)];
    await sql("UPDATE todos SET on_activity_at = ? WHERE id = ?", "2026-10-25T10:00:00.000Z", a.id);
    await sql("UPDATE todos SET on_activity_at = ? WHERE id = ?", "2026-10-25T09:00:00.000Z", b.id);
    const attached = await store.createDoc({ todoId: b.id }, "Brief", "words");
    await tick();
    await store.createDoc({ todoId: a.id }, "Later", "words");
    await store.createSession("product", product.id, "the UX manager", "ux_manager");
    await tick();
    const exploration = await store.createSession("product", product.id, "an exploration");
    await tick();
    const keeper = await store.createSession("product", product.id, "another");
    const kept = await store.createDoc({ sessionId: keeper.id, plan: true }, "Plan", "words");

    expect(await store.a11yThingsOf(product.id)).toMatchObject({
      epic: epic.ref,
      card: b.ref,
      attached: attached.id,
      attachedTo: b.ref,
      exploration: exploration.id,
      kept: kept.id,
      keptBy: keeper.id,
    });
  });
});
