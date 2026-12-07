import { describe, expect, it } from "vitest";
import { openConnection, openStore, PERSONAL_CLIENT_ID, storeOver } from "./index";
import { PRODUCT_SLUG } from "../cells/names";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { pgliteDriver } from "./driver";

describe("openStore", () => {
  it("returns a fully migrated, working store", async () => {
    const store = openStore(TEST_DB);
    expect((await store.listClients()).map((c) => c.id)).toEqual([PERSONAL_CLIENT_ID]);
    expect(await store.listProducts()).toEqual([]);
  });

  describe("a todo's kind, size and lands-code answer (AFK-3404)", () => {
    async function board() {
      const conn = openConnection(TEST_DB);
      const store = Object.assign(storeOver(conn), {
        // The raw writes a release before, or the migration, leaves behind.
        rawQuery: async (text: string, args: unknown[]) => await conn.db.prepare(text.replace(/\$\d+/g, "?")).run(...args),
      });
      const product = await store.createProduct("Widget");
      return { store, product, todo: await store.createTodo(product.id, "Fix the build", BY_HUMAN) };
    }
    const READ = { kind: "defect", size: "M", landsCode: true, reason: "the build fails", model: "Sonnet" } as const;

    it("starts with no answer", async () => {
      const { todo } = await board();
      expect(todo).toMatchObject({ kind: null, size: null, landsCode: null, kindAt: null });
    });

    it("takes afk's three answers in one write, and leaves updated_at alone", async () => {
      const { store, todo } = await board();
      const after = (await store.setTodoReading(todo.id, READ))!;
      expect(after).toMatchObject({ kind: "defect", size: "M", landsCode: true, kindReason: "the build fails", kindModel: "Sonnet" });
      expect(after.kindAt).not.toBeNull();
      expect(after.updatedAt).toBe(todo.updatedAt);
    });

    it("keeps no lands-code answer on a closed todo, whose path shows what happened", async () => {
      const { store, todo } = await board();
      await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
      expect((await store.setTodoReading(todo.id, READ))!).toMatchObject({ kind: "defect", size: "M", landsCode: null });
    });

    it("offers the backfill each todo in its scope missing an answer, and never a hold", async () => {
      const { store, product, todo: open } = await board();
      const read = await store.createTodo(product.id, "Read already", BY_HUMAN);
      await store.setTodoReading(read.id, READ);
      const unsized = await store.createTodo(product.id, "Read before sizes", BY_HUMAN);
      await store.rawQuery("UPDATE todos SET kind = 'feature', kind_at = now() WHERE id = $1", [unsized.id]);
      const ask = await store.createTodo(product.id, "An ask", BY_HUMAN);
      await store.setTodoHold(ask.id, "ask", "Make a key", null);
      const doneLately = await store.createTodo(product.id, "Done lately", BY_HUMAN);
      await store.setTodoState(BY_PLATFORM, doneLately.id, "closed", "done");
      const doneLong = await store.createTodo(product.id, "Done long ago", BY_HUMAN);
      const wontLong = await store.createTodo(product.id, "Won't do, long ago", BY_HUMAN);
      const retired = await store.createTodo(product.id, "Once ops, long ago", BY_HUMAN);
      for (const t of [doneLong, wontLong, retired]) await store.setTodoState(BY_PLATFORM, t.id, "closed", t === wontLong ? "wont_do" : "done");
      await store.rawQuery("UPDATE todos SET closed_at = '2026-09-01' WHERE id IN ($1, $2, $3)", [doneLong.id, wontLong.id, retired.id]);
      // What the migration leaves of a retired kind: none, with its read's time kept.
      await store.rawQuery("UPDATE todos SET kind = NULL, kind_at = '2026-08-30' WHERE id = $1", [retired.id]);
      // Each with its product, whose pool the backfill reads once (AFK-12673).
      expect(await store.todosUnreadForKind()).toEqual(expect.arrayContaining([{ id: open.id, productId: product.id }]));
      expect((await store.todosUnreadForKind()).map((t) => t.id).sort()).toEqual([open.id, unsized.id, doneLately.id, retired.id].sort());
      // A closed todo needs no lands-code answer, so a read one drops out.
      await store.setTodoReading(doneLately.id, READ);
      expect((await store.todosUnreadForKind()).map((t) => t.id)).not.toContain(doneLately.id);
    });

    it("says nothing about a todo that is not there", async () => {
      const { store } = await board();
      expect(await store.setTodoReading("TODO-404", READ)).toBeNull();
    });

    it("offers the wait backfill an open todo read as waiting on the retired deck, which still reads (AFK-3576)", async () => {
      const { store, product, todo: unread } = await board();
      const none = { anchor: null, windowHours: null, event: null, provesAfter: [] };
      const read = await store.createTodo(product.id, "Read, waits on nothing", BY_HUMAN);
      await store.setWaitReading(read.id, none, "sonnet");
      const pass = await store.createTodo(product.id, "Waits on a pass", BY_HUMAN);
      await store.setWaitReading(pass.id, { ...none, event: "ux-pass" }, "sonnet");
      const deck = await store.createTodo(product.id, "Waits on the deck", BY_HUMAN);
      await store.setWaitReading(deck.id, { ...none, event: "deck" }, "sonnet");
      const closedDeck = await store.createTodo(product.id, "Closed, waited on the deck", BY_HUMAN);
      await store.setWaitReading(closedDeck.id, { ...none, event: "deck" }, "sonnet");
      await store.setTodoState(BY_PLATFORM, closedDeck.id, "closed", "done");
      expect((await store.todosUnreadForWaits()).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [unread.id, deck.id].sort().map((id) => ({ id, productId: product.id })),
      );
      expect((await store.getTodo(deck.id))!.waitReading).toEqual({ ...none, event: "deck" });
    });
  });

  it("isolates two stores opened in the same process", async () => {
    const a = openStore(TEST_DB);
    const b = openStore(TEST_DB);
    await a.createClient("Acme");
    expect(await a.listClients()).toHaveLength(2);
    expect(await b.listClients()).toHaveLength(1);
  });

  it("round-trips client → product → repo → todo through a fresh store", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme");
    const product = await store.createProduct("Widget", { ask: "the widget", clientId: client.id });
    expect(product.clientId).toBe(client.id);
    // The slug is the directory name, frozen here and never rewritten.
    expect(product.slug).toBe("widget");
    expect(product.workspacePath.endsWith("/products/widget")).toBe(true);
    const repo = await store.createProductRepo(product.id, "api", {
      remoteUrl: "git@github.com:acme/widget.git",
    });
    expect((await store.getProduct(product.id))!.repos.map((r) => r.id)).toEqual([repo.id]);
    const todo = await store.createTodo(product.id, "Fix the build", BY_HUMAN);
    expect(todo.ref).toBe("TODO-1");
    // Refs keep counting and never reuse numbers.
    expect((await store.createTodo(product.id, "Another", BY_HUMAN)).ref).toBe("TODO-2");
    // Ref-or-uuid lookup, case-insensitive on the ref.
    expect((await store.getTodo("todo-1"))!.id).toBe(todo.id);
    expect((await store.getTodo(todo.id))!.ref).toBe("TODO-1");
    expect(await store.uuidFor("todos", "TODO-1")).toBe(todo.id);
  });

  /* A slug is a directory name, so two products that would take the same one
     cannot both have it — and refusing the second product's *name* would be
     refusing something perfectly reasonable, since names are unique per store
     but a slug is only a sanitised prefix of one. */
  it("suffixes a slug rather than refusing a name that sanitises the same", async () => {
    const store = openStore(TEST_DB);
    expect((await store.createProduct("Widget")).slug).toBe("widget");
    expect((await store.createProduct("widget!")).slug).toBe("widget-2");
  });

  /* A cell takes only a DNS label's characters for a slug (AFK-10741), so a
     dotted name and a suffix past 63 characters both keep to them. */
  it("makes only slugs a cell runs, a suffixed one included", async () => {
    const store = openStore(TEST_DB);
    const slug = new RegExp(PRODUCT_SLUG);
    const dotted = await store.createProduct("matrix v1.36.4");
    expect(dotted.slug).toBe("matrix-v1-36-4");
    const long = "a".repeat(62) + ".b";
    const first = await store.createProduct(long);
    const second = await store.createProduct(`${long}!`);
    expect(first.slug).toBe("a".repeat(62));
    expect(second.slug).toBe(`${"a".repeat(61)}-2`);
    for (const p of [dotted, first, second]) expect(p.slug).toMatch(slug);
  });

  /* Every repo lands direct (AFK-742): a remote is just a remote, recorded
     and cleared freely, and the hold is untouched by either. */
  it("records and clears a repo's remote, leaving its push hold alone", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    // Born pushing — every repo that existed before there was a choice does.
    expect((await store.createProductRepo(product.id, "api")).autoPush).toBe(true);
    expect((await store.updateProductRepo(product.id, "api", { autoPush: false }))!.autoPush).toBe(false);
    const remoted = (await store.updateProductRepo(product.id, "api", { remoteUrl: "git@x:a/b.git" }))!;
    expect([remoted.remoteUrl, remoted.autoPush]).toEqual(["git@x:a/b.git", false]);
    const cleared = (await store.updateProductRepo(product.id, "api", { remoteUrl: "" }))!;
    expect([cleared.remoteUrl, cleared.autoPush]).toEqual([null, false]);
  });

  /* AFK-147. Archived, never deleted — and out of `repos` rather than
     flagged inside it, which is what keeps a retired repo out of the
     briefing and the fan-out without either of those knowing archiving
     exists. Restoring has to bring back exactly what went. */
  it("moves an archived repo out of use, and restores it unchanged", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    await store.createProductRepo(product.id, "api", { remoteUrl: "git@x:a/api.git" });
    await store.createProductRepo(product.id, "ui");

    expect((await store.setProductRepoArchived(product.id, "api", true)).archivedAt).not.toBeNull();
    let p = (await store.getProduct(product.id))!;
    expect(p.repos.map((r) => r.name)).toEqual(["ui"]);
    expect(p.archivedRepos.map((r) => r.name)).toEqual(["api"]);
    // Idempotent, as a product's status is.
    expect((await store.setProductRepoArchived(product.id, "api", true)).archivedAt).not.toBeNull();

    expect((await store.setProductRepoArchived(product.id, "api", false)).archivedAt).toBeNull();
    p = (await store.getProduct(product.id))!;
    expect(p.repos.map((r) => r.name)).toEqual(["api", "ui"]);
    expect(p.repos[0].remoteUrl).toBe("git@x:a/api.git");
  });

  /* A product is a container of repos at every count, including one; the
     whole product is what retires when its last repo does. */
  it("refuses to archive a product's last repo in use", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    await store.createProductRepo(product.id, "api");
    await store.createProductRepo(product.id, "ui");
    await store.setProductRepoArchived(product.id, "api", true);
    await expect(async () => await store.setProductRepoArchived(product.id, "ui", true)).rejects.toThrow(
      /last repo .*archive_product/,
    );
    await expect(async () => await store.setProductRepoArchived(product.id, "nope", true)).rejects.toThrow(
      /no repo named "nope" — it has: ui, api/,
    );
  });

  /* The name stays taken — two rows sharing a directory is the one state that
     cannot be recovered from — and every write that addresses a repo by name
     says why it will not, instead of "no such repo". */
  it("keeps an archived repo's name taken, and out of reach of the repo writes", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    await store.createProductRepo(product.id, "api");
    await store.createProductRepo(product.id, "ui");
    await store.setProductRepoArchived(product.id, "api", true);

    await expect(async () => await store.createProductRepo(product.id, "api")).rejects.toThrow(/archived — restore it/);
    await expect(async () => await store.updateProductRepo(product.id, "api", { autoPush: false })).rejects.toThrow(
      /is archived/,
    );
  });

  it("round-trips a setting, overwriting on rewrite", async () => {
    const store = openStore(TEST_DB);
    expect(await store.getSetting("default_model")).toBeNull();
    await store.setSetting("default_model", "claude-sonnet-5");
    expect(await store.getSetting("default_model")).toBe("claude-sonnet-5");
    await store.setSetting("default_model", "claude-opus-5");
    expect(await store.getSetting("default_model")).toBe("claude-opus-5");
  });

  /* Unset is an absent row, never an empty value: a row that reads as
     configuration and is not is the drift AFK-118 went to the trouble of
     ending, and the settings page's "same as base" is exactly this call. */
  it("unsets a setting by removing its row", async () => {
    const store = openStore(TEST_DB);
    await store.setSetting("default_model.refine", "claude-fable-5-1");
    await store.deleteSetting("default_model.refine");
    expect(await store.getSetting("default_model.refine")).toBeNull();
    // Deleting what was never there is not an error — clearing an already
    // inherited row is an ordinary click.
    await store.deleteSetting("default_model.refine");
  });

  it("finds a created doc through FTS search", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const doc = await store.createDoc(
      { productId: product.id },
      "Deployment runbook",
      "Restart the flux capacitor before every deploy.",
      "ops",
    );
    const hits = await store.searchDocs("capacitor");
    expect(hits.map((h) => h.id)).toEqual([doc.id]);
    expect(hits[0].snippet).toContain("«capacitor»");
    expect(await store.searchDocs("capacitor", { productId: "someone-else" })).toEqual([]);
  });

  it("derives repo cloned-ness through the injected repo-stat", async () => {
    const statted: string[] = [];
    const store = openStore(TEST_DB, {
      repoStat: (localPath) => {
        statted.push(localPath);
        return true;
      },
    });
    const product = await store.createProduct("Widget");
    const repo = await store.createProductRepo(product.id, "api");
    expect(repo.cloned).toBe(true);
    expect(statted).toContain(repo.localPath);
  });

  it("defaults the repo-stat to the filesystem", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget no-such-checkout-3f9a2c");
    expect((await store.createProductRepo(product.id, "api")).cloned).toBe(false);
  });

  it("stamps a UX pass as a timestamp, not a repo commit", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    expect(product.lastUxPassAt).toBeNull();
    const stamped = (await store.recordUxPass(product.id))!;
    expect(stamped.lastUxPassAt).not.toBeNull();
    expect((await store.getProduct(product.id))!.lastUxPassAt).toBe(stamped.lastUxPassAt);
  });

  it("records the CLI session id as the resume handle", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const session = await store.createSession("product", product.id, "docs work");
    expect(session.cliSessionId).toBeNull();
    await store.setSessionCliId(session.id, "cli-uuid-1");
    expect((await store.getSession(session.id))!.cliSessionId).toBe("cli-uuid-1");
    // Re-recorded on every init, so a resume that forks stays current.
    await store.setSessionCliId(session.id, "cli-uuid-2");
    expect((await store.getSession(session.id))!.cliSessionId).toBe("cli-uuid-2");
  });

  it("reads the job a session resolves its model on off the row", async () => {
    // AFK-149: every start and every revival resolves on this, so it has to
    // come back from the row alone.
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme", "ACME");
    const product = await store.createProduct("Widget");
    const todo = await store.createTodo(product.id, "Build the thing", BY_HUMAN);
    expect((await store.createSession("product", product.id, "a question")).job).toBe("explore");
    expect((await store.createSession("client", client.id, "a question")).job).toBe("explore");
    const pass = await store.createSession("product", product.id, "a codebase pass", "architecture");
    expect((await store.getSession(pass.id))!.job).toBe("architecture");
    // A UX pass (AFK-393) is marked the same way, so its revival keeps its rung.
    const uxPass = await store.createSession("product", product.id, "a UX pass", "ux");
    expect((await store.getSession(uxPass.id))!.job).toBe("ux");
    // The column is shared, the meaning is not: `mode` stays a todo's job.
    expect(pass.mode).toBeNull();
    // A todo has one job (AFK-661): a row of a retired one never starts
    // again, and keeps its mode only to say what it was.
    const refine = await store.createSession("todo", todo.id, "Refine AFK-1", "refine");
    expect(refine.job).toBe("do");
    expect(refine.mode).toBe("refine");
    expect((await store.createSession("todo", todo.id, "an old row")).job).toBe("do");
  });

  /* AFK-174. A ref names a piece of intent — a todo, or the exploration that
     drew one — so an exploration takes its number from the counter its todos
     take, and the two can never name the same number twice. */
  it("mints every session above a todo a ref from its todos' counter", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme", "ACME");
    const product = await store.createProduct("Widget", { clientId: client.id });
    const todo = await store.createTodo(product.id, "Build the thing", BY_HUMAN);
    expect(todo.ref).toBe("ACME-1");
    const exploration = await store.createSession("product", product.id, "a question");
    expect(exploration.ref).toBe("ACME-2");
    expect((await store.createTodo(product.id, "What it filed", BY_HUMAN)).ref).toBe("ACME-3");
    // A codebase pass is minted one too, and so is a client's session.
    expect((await store.createSession("product", product.id, "a pass", "architecture")).ref).toBe("ACME-4");
    expect((await store.createSession("client", client.id, "a portfolio question")).ref).toBe("ACME-5");
    // A todo session is spoken of by its todo's ref, and carries none.
    expect((await store.createSession("todo", todo.id, "Do ACME-1", "do")).ref).toBeNull();
    // Found by ref, in any case — and a todo's ref names no session.
    expect((await store.getSessionByRef("acme-2"))!.id).toBe(exploration.id);
    expect(await store.getSessionByRef(todo.ref)).toBeNull();
  });

  it("mints under the default where nobody has chosen a prefix", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Nobody Chose");
    const product = await store.createProduct("Widget", { clientId: client.id });
    expect((await store.createSession("product", product.id, "a question")).ref).toMatch(/^TODO-\d+$/);
    expect((await store.createSession("client", client.id, "a question")).ref).toMatch(/^TODO-\d+$/);
  });

  /* AFK-177. An exploration from before refs is minted one when it is revived
     rather than by a backfill, so only the ones still in use spend a number.
     Its row is written ref-less through a second handle, because no store
     call can make one any more. */
  it("mints an exploration born before refs its ref once, and spends nothing else", async () => {
    const raw = await pgliteDriver(undefined, { pooled: true });
    const store = openStore(TEST_DB, { driver: raw });
    const client = await store.createClient("Acme", "ACME");
    const product = await store.createProduct("Widget", { clientId: client.id });
    const old = await store.createSession("product", product.id, "an old question");
    const oldClient = await store.createSession("client", client.id, "an old portfolio question");
    const todo = await store.createTodo(product.id, "Build the thing", BY_HUMAN);
    const doing = await store.createSession("todo", todo.id, "Do ACME-3", "do");
    await raw.query("UPDATE sessions SET ref = NULL WHERE id IN ($1, $2)", [old.id, oldClient.id]);
    expect((await store.getSession(old.id))!.ref).toBeNull();

    // Minted from the counter as it stands, and found by it.
    expect(await store.mintSessionRef(old.id)).toBe("ACME-4");
    expect((await store.getSessionByRef("acme-4"))!.id).toBe(old.id);
    // A second revival finds it there, and spends no number.
    expect(await store.mintSessionRef(old.id)).toBe("ACME-4");
    expect((await store.createTodo(product.id, "What it filed", BY_HUMAN)).ref).toBe("ACME-5");
    // A client's exploration takes the client's chain.
    expect(await store.mintSessionRef(oldClient.id)).toBe("ACME-6");
    // A todo session is spoken of by its todo, and never takes one.
    expect(await store.mintSessionRef(doing.id)).toBeNull();
    expect((await store.getSession(doing.id))!.ref).toBeNull();
    expect(await store.mintSessionRef("no-such-session")).toBeNull();
    expect(await store.nextRefNumber("ACME")).toBe(7);
  });

  /* The two mention queries behind a todo's references. Both narrow with a
     LIKE and then decide with mentionsRef, and both reach across products on
     purpose: a ref is globally unique, so another product's todo citing this
     one is the case you could not otherwise guess at. */
  describe("what names a ref", () => {
    it("finds todos naming a ref, across products, minus the todo itself", async () => {
      const store = openStore(TEST_DB);
      const one = await store.createProduct("One");
      const two = await store.createProduct("Two");
      const subject = await store.createTodo(one.id, "The subject", BY_HUMAN); // TODO-1
      const citing = await store.createTodo(one.id, "Blocked on TODO-1", BY_HUMAN);
      const elsewhere = await store.createTodo(two.id, "Depends", BY_HUMAN, "See TODO-1 for why.");
      const neighbour = await store.createTodo(one.id, "Unrelated to TODO-10", BY_HUMAN);
      await store.createTodo(one.id, "Nothing to do with it", BY_HUMAN);

      const found = await store.listTodosMentioning(subject.ref, subject.id);
      const ids = found.map((t) => t.id);
      expect(ids).toContain(citing.id);
      // Another product's todo, which is the whole reason this is global.
      expect(ids).toContain(elsewhere.id);
      // A todo never lists itself, however often its body says its own ref.
      expect(ids).not.toContain(subject.id);
      // TODO-10 matches `%TODO-1%`; only the boundary knows better.
      expect(ids).not.toContain(neighbour.id);
    });

    it("keeps closed todos, and says which are closed", async () => {
      // "This was tried and ruled out" is exactly what you came here to find.
      const store = openStore(TEST_DB);
      const product = await store.createProduct("One");
      const subject = await store.createTodo(product.id, "The subject", BY_HUMAN);
      const ruled = await store.createTodo(product.id, "Tried TODO-1 the other way", BY_HUMAN);
      await store.setTodoState(BY_PLATFORM, ruled.id, "closed", "wont_do");

      const found = await store.listTodosMentioning(subject.ref, subject.id);
      expect(found.map((t) => t.id)).toEqual([ruled.id]);
      expect(found[0].state).toBe("closed");
    });

    it("finds docs naming a ref at any altitude, minus the todo's own attachments", async () => {
      const store = openStore(TEST_DB);
      const product = await store.createProduct("One");
      const subject = await store.createTodo(product.id, "The subject", BY_HUMAN);
      const onProduct = await store.createDoc(
        { productId: product.id },
        "Work item model",
        "The rule TODO-1 settled.",
        "architecture",
      );
      const onClient = await store.createDoc(
        { clientId: PERSONAL_CLIENT_ID },
        "House style",
        "As in TODO-1.",
      );
      // Already listed as an attachment six pixels above — not again here.
      await store.createDoc({ todoId: subject.id }, "The plan", "TODO-1, in full.");
      await store.createDoc({ productId: product.id }, "Neighbour", "All about TODO-10.");

      // Ordered as listDocsFor orders — folder, then title — so no caller
      // re-sorts. The root folder ("") comes before "architecture".
      const ids = (await store.listDocsMentioning(subject.ref, subject.id)).map((d) => d.id);
      expect(ids).toEqual([onClient.id, onProduct.id]);
    });
  });
});

/**
 * The prefix chain, which is the thing AFK-22 was filed over: a product's
 * override shadows its client's, and only the *source* says which of the two
 * a given prefix is. Both halves are asserted everywhere, because a resolver
 * that got the string right and the source wrong would still mislead every
 * reader of it.
 */
/**
 * The mark: one nullable timestamp on the todo, and the whole of what the
 * store knows about Activity (ADR 0002). Which column a card sits in is
 * derived from its sessions, and the queue lives in memory — so there is
 * nothing else here to test, which is the point of the shape.
 */
describe("a todo on Activity", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    return { store, product, todo: await store.createTodo(product.id, "Build the thing", BY_HUMAN) };
  }

  it("starts off Activity", async () => {
    const { store, todo } = await board();
    expect(todo.onActivityAt).toBeNull();
    expect(await store.listTodosOnActivity()).toEqual([]);
  });

  it("goes on and comes off", async () => {
    const { store, todo } = await board();
    expect((await store.setTodoOnActivity(BY_PLATFORM, todo.id, true))!.onActivityAt).not.toBeNull();
    expect((await store.listTodosOnActivity()).map((t) => t.ref)).toEqual([todo.ref]);
    expect((await store.setTodoOnActivity(BY_PLATFORM, todo.id, false))!.onActivityAt).toBeNull();
    expect(await store.listTodosOnActivity()).toEqual([]);
  });

  /* A closed todo stays on Activity — that is the Done column, and it holds
     the card until its work is pushed and the hours are up. */
  it("stays on when it closes", async () => {
    const { store, todo } = await board();
    await store.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "closed"))!.onActivityAt).not.toBeNull();
  });

  /* Reopening takes it off, and the rule lives in the store rather than in
     either caller — which is what makes the PATCH route and the `close_todo`
     tool agree about it without either knowing Activity exists. */
  it("comes off when it is reopened", async () => {
    const { store, todo } = await board();
    await store.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await store.setTodoState(BY_PLATFORM, todo.id, "closed");
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "open"))!.onActivityAt).toBeNull();
  });

  it("has nothing to say about a todo that is not there", async () => {
    const { store } = await board();
    expect(await store.setTodoOnActivity(BY_PLATFORM, "00000000-0000-0000-0000-000000000000", true)).toBeNull();
  });
});

describe("todoPrefixFor", () => {
  it("takes the client's prefix when the product has none", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme", "ACME");
    const product = await store.createProduct("Widget", { clientId: client.id });
    expect(await store.todoPrefixFor(product.id)).toMatchObject({
      prefix: "ACME",
      source: "client",
    });
    expect((await store.createTodo(product.id, "One", BY_HUMAN)).ref).toBe("ACME-1");
  });

  it("lets the product's own override shadow its client's", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme", "ACME");
    const product = await store.createProduct("Widget", {
      clientId: client.id,
      todoPrefix: "WID",
    });
    expect(await store.todoPrefixFor(product.id)).toMatchObject({
      prefix: "WID",
      source: "product",
    });
    expect((await store.createTodo(product.id, "One", BY_HUMAN)).ref).toBe("WID-1");
  });

  it("falls back to TODO when nobody has chosen", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    expect(await store.todoPrefixFor(product.id)).toMatchObject({
      prefix: "TODO",
      source: "default",
    });
  });

  /* The whole misreading AFK-22 records: a client rotation looks like it
     takes its products' refs with it, and for an overriding product it never
     does. */
  it("leaves an overriding product untouched when its client rotates", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme", "ACME");
    const inherits = await store.createProduct("Widget", { clientId: client.id });
    const overrides = await store.createProduct("Gadget", {
      clientId: client.id,
      todoPrefix: "GAD",
    });
    await store.updateClient(client.id, { todoPrefix: "LH" });
    expect((await store.todoPrefixFor(inherits.id)).prefix).toBe("LH");
    expect((await store.todoPrefixFor(overrides.id)).prefix).toBe("GAD");
  });

  /* Rotation, not rename: the counter for a newly chosen prefix is seeded so
     it starts at 1, and refs minted under the old one still resolve. */
  it("seeds the counter for a prefix chosen at creation, and keeps old refs resolving", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const before = await store.createTodo(product.id, "Minted under the default", BY_HUMAN);
    expect(before.ref).toBe("TODO-1");
    await store.updateProduct(product.id, { todoPrefix: "wid" });
    // Normalised on the way in, exactly as the client path does it.
    expect((await store.getProduct(product.id))!.todoPrefix).toBe("WID");
    expect((await store.createTodo(product.id, "After", BY_HUMAN)).ref).toBe("WID-1");
    expect((await store.getTodo("TODO-1"))!.id).toBe(before.id);
  });

  it("clears the override with an empty prefix, back to inheriting", async () => {
    const store = openStore(TEST_DB);
    const client = await store.createClient("Acme", "ACME");
    const product = await store.createProduct("Widget", {
      clientId: client.id,
      todoPrefix: "WID",
    });
    await store.updateProduct(product.id, { todoPrefix: "" });
    expect(await store.todoPrefixFor(product.id)).toMatchObject({
      prefix: "ACME",
      source: "client",
    });
  });

  it("refuses a prefix the ref pattern could not parse", async () => {
    const store = openStore(TEST_DB);
    await expect(async () => await store.createProduct("Widget", { todoPrefix: "W1" })).rejects.toThrow(
      /2–8 letters/,
    );
  });
});

/*
 * updated_at means "the intent's text last changed" — and nothing else. The
 * negative cases are the todo's whole reason to exist: a drag re-ranks half
 * the board in one statement, the classifier sweeps kinds in bulk overnight,
 * and close/reopen have closed_at — any of them bumping "modified" would
 * stamp a lie across rows nobody touched.
 */
describe("a todo's timestamps", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    return { store, product, todo: await store.createTodo(product.id, "Fix the build", BY_HUMAN) };
  }

  /** The strftime the store writes has millisecond grain; step past it. */
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("starts exactly equal to createdAt — equality is 'never edited'", async () => {
    const { todo } = await board();
    expect(todo.updatedAt).toBe(todo.createdAt);
  });

  it("bumps when the title changes, and when the body does", async () => {
    const { store, todo } = await board();
    await settle();
    const titled = (await store.updateTodo(BY_PLATFORM, todo.id, { title: "Fix the build on CI" }))!;
    expect(titled.updatedAt > titled.createdAt).toBe(true);
    await settle();
    const bodied = (await store.updateTodo(BY_PLATFORM, todo.id, { body: "It reds on arm64 only." }))!;
    expect(bodied.updatedAt > titled.updatedAt).toBe(true);
  });

  it("does not bump on a no-op save, or on undefined fields", async () => {
    const { store, todo } = await board();
    await settle();
    // The todo PATCH route calls updateTodo on every request, state-only and
    // kind-only ones included — this is the shape those arrive in.
    expect((await store.updateTodo(BY_PLATFORM, todo.id, {}))!.updatedAt).toBe(todo.createdAt);
    expect(
      (await store.updateTodo(BY_PLATFORM, todo.id, { title: todo.title, body: todo.body }))!.updatedAt,
    ).toBe(todo.createdAt);
  });

  it("does not bump on close or reopen — closed_at already says when", async () => {
    const { store, todo } = await board();
    await settle();
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "closed"))!.updatedAt).toBe(todo.createdAt);
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "open"))!.updatedAt).toBe(todo.createdAt);
  });

  it("does not bump on afk's reading of its kind (AFK-3404)", async () => {
    const { store, todo } = await board();
    await settle();
    expect(
      (await store.setTodoReading(todo.id, { kind: "proof", size: "S", landsCode: false, reason: "a reason", model: "Sonnet" }))!.updatedAt,
    ).toBe(todo.createdAt);
  });
});

/*
 * AFK-220, ADR 0027. `ranked_at` says when a human last placed a todo: every
 * act that does stamps it, and nothing else moves it.
 */
describe("a todo's ranked_at", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const todo = await store.createTodo(product.id, "Fix the build", BY_HUMAN);
    const other = await store.createTodo(product.id, "Another", BY_HUMAN);
    return { store, product, todo, other };
  }
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const later = (a: string, b: string) => expect(a > b).toBe(true);

  it("is the filing instant on a new todo", async () => {
    const { todo } = await board();
    expect(todo.rankedAt).toBe(todo.createdAt);
  });

  it("stamps a reopen, a thaw, a surface now and leaving Activity", async () => {
    const { store, todo } = await board();
    let last = todo.rankedAt;
    const step = async (act: () => void | Promise<void>) => {
      await settle();
      await act();
      const now = (await store.getTodo(todo.id))!.rankedAt;
      later(now, last);
      last = now;
    };
    await store.setTodoState(BY_PLATFORM, todo.id, "closed");
    await step(async () => {
      await store.setTodoState(BY_PLATFORM, todo.id, "open");
    });
    await store.setTodoIced(BY_PLATFORM, todo.id, true);
    await step(async () => {
      await store.setTodoIced(BY_PLATFORM, todo.id, false);
    });
    await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, "2099-01-01");
    await step(async () => {
      await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, null);
    });
    await store.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await step(async () => {
      await store.setTodoOnActivity(BY_PLATFORM, todo.id, false);
    });
  });

  it("does not move on icing, scheduling, Start, a close, a kind or an edit", async () => {
    const { store, todo } = await board();
    await settle();
    await store.setTodoIced(BY_PLATFORM, todo.id, true);
    await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, "2099-01-01");
    await store.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await store.setTodoReading(todo.id, { kind: "defect", size: "M", landsCode: true, reason: null, model: "Sonnet" });
    await store.updateTodo(BY_PLATFORM, todo.id, { title: "Fix the build on CI" });
    await store.setTodoState(BY_PLATFORM, todo.id, "closed");
    expect((await store.getTodo(todo.id))!.rankedAt).toBe(todo.rankedAt);
  });
});

/*
 * AFK-2910, ADR 0101. A todo's place is when it was filed: what decides what
 * starts reads oldest filed first, and a list a person reads shows the newest
 * filed first. No act moves a todo, and a tie in the filing stamp breaks by
 * the ref's number.
 */
describe("a todo's filing place", () => {
  async function board() {
    const raw = await pgliteDriver(undefined, { pooled: true });
    const store = openStore(TEST_DB, { driver: raw });
    const widget = await store.createProduct("Widget");
    const gadget = await store.createProduct("Gadget");
    const a = await store.createTodo(widget.id, "A", BY_HUMAN);
    const b = await store.createTodo(gadget.id, "B", BY_HUMAN);
    const c = await store.createTodo(widget.id, "C", BY_HUMAN);
    return { raw, store, widget, gadget, a, b, c };
  }
  const titles = (todos: { title: string }[]) => todos.map((t) => t.title);

  it("lists a product's todos newest filed first, open before closed", async () => {
    const { store, widget, a, c } = await board();
    await store.createTodo(widget.id, "D", BY_HUMAN);
    expect(titles(await store.listOpenTodosForProduct(widget.id))).toEqual(["D", "C", "A"]);
    await store.setTodoState(BY_PLATFORM, c.id, "closed");
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    expect(titles(await store.listTodosForProduct(widget.id))).toEqual(["D", "A", "C"]);
  });

  it("reads the open work oldest filed first, leaving out what is closed or archived", async () => {
    const { store, gadget, a, b, c } = await board();
    const iced = (await store.setTodoIced(BY_PLATFORM, b.id, true))!;
    expect(titles(await store.listOpenWork())).toEqual(["A", "B", "C"]);
    expect((await store.listOpenWork())[1].icedAt).toBe(iced.icedAt);
    await store.setTodoOnActivity(BY_PLATFORM, c.id, true);
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    expect(titles(await store.listOpenWork())).toEqual(["B", "C"]);
    await store.setProductStatus(gadget.id, "archived");
    expect(titles(await store.listOpenWork())).toEqual(["C"]);
  });

  it("keeps a reopened, a surfaced, a thawed and a stopped todo in its filing place", async () => {
    const { store, a } = await board();
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    await store.setTodoState(BY_PLATFORM, a.id, "open");
    expect(titles(await store.listOpenWork())).toEqual(["A", "B", "C"]);
    await store.setTodoSurfacesOn(BY_PLATFORM, a.id, "2099-01-01");
    await store.setTodoSurfacesOn(BY_PLATFORM, a.id, null);
    expect(titles(await store.listOpenWork())).toEqual(["A", "B", "C"]);
    await store.setTodoIced(BY_PLATFORM, a.id, true);
    await store.setTodoIced(BY_PLATFORM, a.id, false);
    expect(titles(await store.listOpenWork())).toEqual(["A", "B", "C"]);
    await store.setTodoOnActivity(BY_PLATFORM, a.id, true);
    await store.setTodoOnActivity(BY_PLATFORM, a.id, false);
    expect(titles(await store.listOpenWork())).toEqual(["A", "B", "C"]);
  });

  it("breaks a tie in the filing stamp by the ref's number, never its text", async () => {
    const { raw, store, widget, a, c } = await board();
    // One stamp, as a statement writing several rows gives them, on refs
    // whose text sorts the other way from their numbers.
    await raw.query("UPDATE todos SET ref = 'WID-999' WHERE id = $1", [c.id]);
    await raw.query("UPDATE todos SET ref = 'WID-1000' WHERE id = $1", [a.id]);
    await raw.query("UPDATE todos SET created_at = '2026-10-28T08:00:00.000Z' WHERE id IN ($1, $2)", [a.id, c.id]);
    expect(titles(await store.listOpenWork([widget.id]))).toEqual(["C", "A"]);
    expect(titles(await store.listOpenTodosForProduct(widget.id))).toEqual(["A", "C"]);
  });
});

/*
 * AFK-153. A scheduled todo is an open todo with a day on it rather than a
 * state, so every rule here is one the store holds for all its callers: the
 * day comes off whenever the todo becomes current or finished, and taking it
 * off is surfacing, which leaves the todo in its filing place (AFK-2910).
 */
describe("a scheduled todo", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const older = await store.createTodo(product.id, "Already here", BY_HUMAN);
    const todo = await store.createTodo(product.id, "Renew the certificate", BY_HUMAN, "", "2027-08-11");
    const newer = await store.createTodo(product.id, "Filed after it", BY_HUMAN);
    return { store, product, older, todo, newer };
  }

  it("is filed open, with its day", async () => {
    const { todo, older } = await board();
    expect(todo.state).toBe("open");
    expect(todo.surfacesOn).toBe("2027-08-11");
    expect(older.surfacesOn).toBeNull();
  });

  it("comes back between what was filed before and after it when the day comes off", async () => {
    const { store, product, todo } = await board();
    const surfaced = (await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, null))!;
    expect(surfaced.surfacesOn).toBeNull();
    expect((await store.listOpenWork([product.id])).map((t) => t.title)).toEqual(["Already here", "Renew the certificate", "Filed after it"]);
  });

  it("is only rescheduled when given another day", async () => {
    const { store, todo } = await board();
    const moved = (await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, "2027-09-01"))!;
    expect(moved.surfacesOn).toBe("2027-09-01");
  });

  it("refuses a day on a closed todo", async () => {
    const { store, older } = await board();
    await store.setTodoState(BY_PLATFORM, older.id, "closed");
    await expect(async () => await store.setTodoSurfacesOn(BY_PLATFORM, older.id, "2027-01-01")).rejects.toThrow(/closed/);
  });

  it("loses its day when it closes, and comes back plain when reopened", async () => {
    const { store, todo } = await board();
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do"))!.surfacesOn).toBeNull();
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "open"))!.surfacesOn).toBeNull();
  });

  /* Start is the other way a todo becomes current early. */
  it("loses its day when Start puts it on Activity", async () => {
    const { store, todo } = await board();
    const started = (await store.setTodoOnActivity(BY_PLATFORM, todo.id, true))!;
    expect(started.surfacesOn).toBeNull();
  });

  it("is due on its day and after it, soonest first, across products", async () => {
    const { store, todo, older } = await board();
    const elsewhere = await store.createProduct("Gadget");
    const sooner = await store.createTodo(elsewhere.id, "Check the RSS", BY_HUMAN, "", "2027-08-01");
    await store.setTodoState(BY_PLATFORM, older.id, "closed");
    expect(await store.listTodosDue("2027-07-31")).toEqual([]);
    expect((await store.listTodosDue("2027-08-10")).map((t) => t.id)).toEqual([sooner.id]);
    expect((await store.listTodosDue("2027-08-11")).map((t) => t.id)).toEqual([sooner.id, todo.id]);
  });

  it("holds the day's shape at the column, whatever the caller checked", async () => {
    const { store, product } = await board();
    await expect(async () => await store.createTodo(product.id, "Bad day", BY_HUMAN, "", "11/08/2027")).rejects.toThrow(
      // Postgres's `date` refusing it.
      /date\/time field value out of range|invalid input syntax for type date/,
    );
  });
});

/*
 * AFK-201. Iced is a mark on an open todo, like a day: it keeps the todo's
 * filing place, and it comes off whenever the todo becomes current or finished.
 */
describe("an iced todo", () => {
  async function board() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const older = await store.createTodo(product.id, "Already here", BY_HUMAN);
    const todo = await store.createTodo(product.id, "Maybe one day", BY_HUMAN);
    const newer = await store.createTodo(product.id, "Filed after it", BY_HUMAN);
    return { store, product, older, todo, newer };
  }

  it("is marked, and stays open", async () => {
    const { store, todo } = await board();
    const iced = (await store.setTodoIced(BY_PLATFORM, todo.id, true))!;
    expect(iced.state).toBe("open");
    expect(iced.icedAt).not.toBeNull();
  });

  it("keeps the time it was first iced when iced again", async () => {
    const { store, todo } = await board();
    const first = (await store.setTodoIced(BY_PLATFORM, todo.id, true))!;
    expect((await store.setTodoIced(BY_PLATFORM, todo.id, true))!.icedAt).toBe(first.icedAt);
  });

  it("thaws in its filing place", async () => {
    const { store, product, todo } = await board();
    await store.setTodoIced(BY_PLATFORM, todo.id, true);
    const thawed = (await store.setTodoIced(BY_PLATFORM, todo.id, false))!;
    expect(thawed.icedAt).toBeNull();
    expect((await store.listOpenWork([product.id])).map((t) => t.title)).toEqual(["Already here", "Maybe one day", "Filed after it"]);
  });

  it("loses its day when iced, and its ice when scheduled", async () => {
    const { store, todo } = await board();
    await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, "2027-08-11");
    const iced = (await store.setTodoIced(BY_PLATFORM, todo.id, true))!;
    expect(iced.surfacesOn).toBeNull();
    const scheduled = (await store.setTodoSurfacesOn(BY_PLATFORM, todo.id, "2027-08-11"))!;
    expect(scheduled.icedAt).toBeNull();
    expect(scheduled.surfacesOn).toBe("2027-08-11");
  });

  it("thaws when Start puts it on Activity", async () => {
    const { store, todo } = await board();
    await store.setTodoIced(BY_PLATFORM, todo.id, true);
    const started = (await store.setTodoOnActivity(BY_PLATFORM, todo.id, true))!;
    expect(started.icedAt).toBeNull();
  });

  it("loses its ice when it closes, and comes back plain when reopened", async () => {
    const { store, todo } = await board();
    await store.setTodoIced(BY_PLATFORM, todo.id, true);
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do"))!.icedAt).toBeNull();
    expect((await store.setTodoState(BY_PLATFORM, todo.id, "open"))!.icedAt).toBeNull();
  });

  it("refuses a closed todo and one on Activity", async () => {
    const { store, older, todo } = await board();
    await store.setTodoState(BY_PLATFORM, older.id, "closed");
    await expect(async () => await store.setTodoIced(BY_PLATFORM, older.id, true)).rejects.toThrow(/closed/);
    await store.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await expect(async () => await store.setTodoIced(BY_PLATFORM, todo.id, true)).rejects.toThrow(/Activity/);
  });

  it("holds the rule at the column, whatever the caller checked", async () => {
    const raw = await pgliteDriver(undefined, { pooled: true });
    const store = openStore(TEST_DB, { driver: raw });
    const product = await store.createProduct("Widget");
    const closed = await store.createTodo(product.id, "Finished", BY_HUMAN);
    await store.setTodoState(BY_PLATFORM, closed.id, "closed");
    const started = await store.createTodo(product.id, "Started", BY_HUMAN);
    await store.setTodoOnActivity(BY_PLATFORM, started.id, true);
    const dated = await store.createTodo(product.id, "Dated", BY_HUMAN, "", "2027-08-11");
    for (const t of [closed, started, dated]) {
      await expect(raw.query("UPDATE todos SET iced_at = '2026-09-16T00:00:00.000Z' WHERE id = $1", [t.id])).rejects.toThrow(
        /check constraint/,
      );
    }
  });

  it("is left out of its product's open count", async () => {
    const { store, product, todo } = await board();
    const count = async () =>
      (await store.listProductsWithContext()).find((p) => p.id === product.id)!.openTodos;
    expect(await count()).toBe(3);
    await store.setTodoIced(BY_PLATFORM, todo.id, true);
    expect(await count()).toBe(2);
  });
});

/*
 * AFK-1184: what a person did to each product's Roadmap rows. What a row is
 * is `order.ts`'s; the store keeps places and ice.
 */
describe("the order's placements", () => {
  async function setup() {
    const store = openStore(TEST_DB);
    const p = await store.createProduct(`Order ${Math.random()}`);
    const placed = async () => (await store.listPlacements([p.id])).filter((x) => x.position !== null).map((x) => x.key);
    return { store, p, placed };
  }

  it("places at the end, at the front, or just ahead of another row, and moves a placed row without restamping it", async () => {
    const { store, p, placed } = await setup();
    const first = await store.placeRow(BY_PLATFORM, p.id, "todo:a");
    await store.placeRow(BY_PLATFORM, p.id, "todo:b");
    await store.placeRow(BY_PLATFORM, p.id, "todo:c", "front");
    await store.placeRow(BY_PLATFORM, p.id, "todo:d", { before: "todo:b" });
    expect(await placed()).toEqual(["todo:c", "todo:a", "todo:d", "todo:b"]);
    const moved = await store.placeRow(BY_PLATFORM, p.id, "todo:a", "end");
    expect(moved.placedAt).toBe(first.placedAt);
    expect(await placed()).toEqual(["todo:c", "todo:d", "todo:b", "todo:a"]);
  });

  it("takes a row out, and ices and thaws it where it was", async () => {
    const { store, p, placed } = await setup();
    for (const k of ["epic:e", "todo:a", "todo:b"]) await store.placeRow(BY_PLATFORM, p.id, k);
    await store.unplaceRow(BY_PLATFORM, p.id, "todo:a");
    expect(await placed()).toEqual(["epic:e", "todo:b"]);
    await store.setRowIced(BY_PLATFORM, p.id, "epic:e", true);
    expect((await store.listPlacements([p.id])).find((x) => x.key === "epic:e")!.icedAt).not.toBeNull();
    await store.setRowIced(BY_PLATFORM, p.id, "epic:e", false);
    expect(await placed()).toEqual(["epic:e", "todo:b"]);
  });

  it("keeps upkeep's own order on the todos, and clears it with a close", async () => {
    const { store, p } = await setup();
    const [x, y] = [await store.createTodo(p.id, "x", BY_HUMAN), await store.createTodo(p.id, "y", BY_HUMAN)];
    await store.setUpkeepPosition(BY_PLATFORM, x.id, "end");
    await store.setUpkeepPosition(BY_PLATFORM, y.id, "front");
    expect((await store.getTodo(y.id))!.upkeepPosition!).toBeLessThan((await store.getTodo(x.id))!.upkeepPosition!);
    await store.setTodoState(BY_PLATFORM, x.id, "closed", "done");
    expect((await store.getTodo(x.id))!.upkeepPosition).toBeNull();
    await store.setUpkeepPosition(BY_PLATFORM, y.id, null);
    expect((await store.getTodo(y.id))!.upkeepPosition).toBeNull();
  });

  it("sets upkeep's share in whole percent, and refuses what is not", async () => {
    const { store, p } = await setup();
    expect((await store.getProduct(p.id))!.upkeepShare).toBe(25);
    await store.setUpkeepShare(p.id, 40);
    expect((await store.getProduct(p.id))!.upkeepShare).toBe(40);
    await expect(async () => await store.setUpkeepShare(p.id, 101)).rejects.toThrow(/whole percent/);
  });

  it("holds a todo a person takes off Activity or reopens, and a Start lifts it", async () => {
    const { store, p } = await setup();
    const t = await store.createTodo(p.id, "t", BY_HUMAN);
    await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
    await store.setTodoOnActivity(BY_PLATFORM, t.id, false);
    expect((await store.getTodo(t.id))!.stoppedAt).not.toBeNull();
    await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
    expect((await store.getTodo(t.id))!.stoppedAt).toBeNull();
    await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
    await store.setTodoState(BY_PLATFORM, t.id, "open");
    expect((await store.getTodo(t.id))!.stoppedAt).not.toBeNull();
    // A failed spawn's requeue holds nothing.
    await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
    await store.requeueStart(BY_PLATFORM, t.id);
    expect(await store.getTodo(t.id)).toMatchObject({ onActivityAt: null, stoppedAt: null });
  });

  it("names the person who held it, and clears them with the hold (AFK-1271)", async () => {
    const { store, p } = await setup();
    const ada = { id: "person-ada", name: "Ada Okafor" };
    const tom = { id: "person-tom", name: "Tom Reyes" };
    const t = await store.createTodo(p.id, "t", BY_HUMAN);
    await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
    expect((await store.setTodoOnActivity(BY_PLATFORM, t.id, false, ada))!.stoppedBy).toEqual(ada);
    expect((await store.getTodo(t.id))!.stoppedBy).toEqual(ada);
    expect((await store.setTodoOnActivity(BY_PLATFORM, t.id, true))!.stoppedBy).toBeNull();
    // Taken off with nobody named: held, by nobody in particular.
    await store.setTodoOnActivity(BY_PLATFORM, t.id, false);
    expect(await store.getTodo(t.id)).toMatchObject({ stoppedBy: null });
    expect((await store.getTodo(t.id))!.stoppedAt).not.toBeNull();
    // Closing clears it; the person who reopens holds it.
    await store.setTodoOnActivity(BY_PLATFORM, t.id, true);
    await store.setTodoOnActivity(BY_PLATFORM, t.id, false, ada);
    await store.setTodoState(BY_PLATFORM, t.id, "closed", "done", "user", ada);
    expect((await store.getTodo(t.id))!.stoppedBy).toBeNull();
    expect((await store.setTodoState(BY_PLATFORM, t.id, "open", "done", null, tom))!.stoppedBy).toEqual(tom);
    // A closed todo taken off Activity is not held, so nobody holds it.
    await store.setTodoState(BY_PLATFORM, t.id, "closed", "done");
    await store.setTodoOnActivity(BY_PLATFORM, t.id, false, ada);
    expect(await store.getTodo(t.id)).toMatchObject({ stoppedAt: null, stoppedBy: null });
  });
});
