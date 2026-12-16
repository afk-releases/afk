import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, getTodo } from "@/lib/store/bound/products";
import { afkReadsOf, giveGrant, grantsOfClient, revokeGrant } from "@/lib/store/bound/reach";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { assembleProductContext } from "./context";
import { draftedTodo } from "./loose-end-drafts";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "./harness-mcp";
import { callerFor, editsAcross, grantAllows } from "./reach";
import type { HarnessTool, TextTool } from "./harness-tool";

/**
 * Reach (AFK-993, ADR 0074), held through the tools a session is served:
 * siblings unless the client keeps its products apart, another client only by
 * a grant of the right width, writes only by an editing grant, and afk's own
 * sessions reading everything with each read of another client's work logged
 * where that client sees it.
 */

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

const call = async (tools: HarnessTool[], name: string, args: object) => String(await tool(tools, name).run(args as never));

let n = 0;
const platformSlug = process.env.AFK_HISTORY_PLATFORM;

/** Acme (two products) and Other (one), each product with a todo and a document; a session on Acme's first. */
async function aBoard() {
  n += 1;
  const acme = await createClient(`Acme ${n}`);
  const other = await createClient(`Other ${n}`);
  const mine = await createProduct(`Mine ${n}`, { clientId: acme.id });
  const sibling = await createProduct(`Sibling ${n}`, { clientId: acme.id });
  const theirs = await createProduct(`Theirs ${n}`, { clientId: other.id });
  const siblingTodo = await createTodo(sibling.id, "Sibling's work", BY_HUMAN, `zebra${n} sibling`);
  const theirTodo = await createTodo(theirs.id, "Their work", BY_HUMAN, `zebra${n} theirs`);
  const theirDoc = await createDoc({ productId: theirs.id }, "ePOS integration", "how to integrate");
  const theirOtherDoc = await createDoc({ productId: theirs.id }, "Pricing", "not for you");
  const siblingDoc = await createDoc({ productId: sibling.id }, "Sibling notes", "notes");
  const session = await createSession("product", mine.id, "An exploration");
  const tools = await productTools(mine.id, session.id);
  return { acme, other, mine, sibling, theirs, siblingTodo, theirTodo, theirDoc, theirOtherDoc, siblingDoc, session, tools, term: `zebra${n}` };
}

describe("within a client", () => {
  it("reaches a sibling's todos and documents by default", async () => {
    const b = await aBoard();
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: b.siblingTodo.ref })).title).toBe("Sibling's work");
    expect(JSON.parse(await call(b.tools, "read_doc", { doc_id: b.siblingDoc.id })).title).toBe("Sibling notes");
  });

  it("stops at its own product once the client keeps its products apart, everywhere included", async () => {
    const b = await aBoard();
    await updateClient(b.acme.id, { productsApart: true });
    await expect(call(b.tools, "read_todo", { todo_id: b.siblingTodo.ref })).rejects.toThrow(/outside what this session may read/);
    await expect(call(b.tools, "read_doc", { doc_id: b.siblingDoc.id })).rejects.toThrow(/outside what this session may read/);
    await expect(call(b.tools, "list_todos", { product_id: b.sibling.id })).rejects.toThrow(/outside/);
    expect(await call(b.tools, "search_todos", { query: b.term, everywhere: true })).toBe("no matches");
    // Filing onto the sibling's list stays open.
    const filed = JSON.parse(await call(b.tools, "add_todo", { title: "For you", product_id: b.sibling.id }));
    expect(filed.ref).toBeTruthy();
  });

  it("is reopened sibling by sibling by a grant", async () => {
    const b = await aBoard();
    await updateClient(b.acme.id, { productsApart: true });
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.acme.id, width: "product", productId: b.sibling.id, givenBy: "Avery" });
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: b.siblingTodo.ref })).title).toBe("Sibling's work");
  });

  it("needs no grant while the client keeps its products together", async () => {
    const b = await aBoard();
    const refused = await giveGrant({
      readerProductId: b.mine.id,
      ownerClientId: b.acme.id,
      width: "product",
      productId: b.sibling.id,
      givenBy: "Avery",
    }).catch((e: Error) => e.message);
    expect(refused).toMatch(/already reach each other/);
  });
});

describe("across clients", () => {
  it("refuses a read without a grant, and finds nothing of theirs everywhere", async () => {
    const b = await aBoard();
    await expect(call(b.tools, "read_todo", { todo_id: b.theirTodo.ref })).rejects.toThrow(/outside what this session may read/);
    await expect(call(b.tools, "read_doc", { doc_id: b.theirDoc.id })).rejects.toThrow(/outside/);
    const hits = JSON.parse(await call(b.tools, "search_todos", { query: b.term, everywhere: true }));
    expect(hits.map((h: { ref: string }) => h.ref)).toEqual([b.siblingTodo.ref]);
  });

  it("opens one document, and nothing else, to a document grant", async () => {
    const b = await aBoard();
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "document", documentId: b.theirDoc.id, givenBy: "Avery" });
    expect(JSON.parse(await call(b.tools, "read_doc", { doc_id: b.theirDoc.id })).title).toBe("ePOS integration");
    await expect(call(b.tools, "read_doc", { doc_id: b.theirOtherDoc.id })).rejects.toThrow(/outside/);
    await expect(call(b.tools, "read_todo", { todo_id: b.theirTodo.ref })).rejects.toThrow(/outside/);
  });

  it("opens the whole product to a product grant, for reading only", async () => {
    const b = await aBoard();
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    expect(JSON.parse(await call(b.tools, "read_todo", { todo_id: b.theirTodo.ref })).title).toBe("Their work");
    expect(JSON.parse(await call(b.tools, "read_doc", { doc_id: b.theirOtherDoc.id })).title).toBe("Pricing");
    await expect(call(b.tools, "edit_todo", { todo_id: b.theirTodo.ref, old_string: "theirs", new_string: "mine" })).rejects.toThrow(
      /outside what this session may change/,
    );
    await expect(call(b.tools, "close_todo", { todo_id: b.theirTodo.ref, outcome: "wont_do" })).rejects.toThrow(/may change/);
  });

  it("edits with a grant that says so, and stops once it is revoked", async () => {
    const b = await aBoard();
    const grant = await giveGrant({
      readerProductId: b.mine.id,
      ownerClientId: b.other.id,
      width: "product",
      productId: b.theirs.id,
      edit: true,
      givenBy: "Avery",
    });
    await call(b.tools, "edit_todo", { todo_id: b.theirTodo.ref, old_string: "theirs", new_string: "ours" });
    expect((await getTodo(b.theirTodo.id))?.body).toContain("ours");
    await revokeGrant(grant.id, b.other.id, "Avery");
    await expect(call(b.tools, "read_todo", { todo_id: b.theirTodo.ref })).rejects.toThrow(/outside/);
    const { given, received } = await grantsOfClient(b.other.id);
    expect([given, received]).toEqual([[], []]);
  });

  it("edits across clients only by a product grant that edits (AFK-14265)", async () => {
    const b = await aBoard();
    expect(await editsAcross(b.mine.id)).toBe(false);
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    expect(await editsAcross(b.mine.id)).toBe(false);
    const grant = await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, edit: true, givenBy: "Avery" });
    expect(await editsAcross(b.mine.id)).toBe(true);
    expect(await editsAcross(b.theirs.id)).toBe(false);
    await revokeGrant(grant.id, b.other.id, "Avery");
    expect(await editsAcross(b.mine.id)).toBe(false);
  });

  it("is not across clients for a kept-apart sibling's editing grant (AFK-14265)", async () => {
    const b = await aBoard();
    await updateClient(b.acme.id, { productsApart: true });
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.acme.id, width: "product", productId: b.sibling.id, edit: true, givenBy: "Avery" });
    expect(await editsAcross(b.mine.id)).toBe(false);
  });

  it("keeps filing onto another client's list open", async () => {
    const b = await aBoard();
    const filed = JSON.parse(await call(b.tools, "add_todo", { title: "Found on the way", product_id: b.theirs.id }));
    expect(filed.ref).toBeTruthy();
  });

  it("is seen by both clients, and only its giver revokes it", async () => {
    const b = await aBoard();
    const grant = await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "route", productId: b.theirs.id, route: "sales", givenBy: "Avery" });
    expect((await grantsOfClient(b.other.id)).given.map((g) => g.id)).toEqual([grant.id]);
    expect((await grantsOfClient(b.acme.id)).received.map((g) => g.id)).toEqual([grant.id]);
    expect(await revokeGrant(grant.id, b.acme.id, "Someone")).toBeNull();
    expect(await grantAllows(b.mine.id, b.theirs.id, "sales")).toBe(true);
    expect(await grantAllows(b.mine.id, b.theirs.id, "stock")).toBe(false);
  });
});

describe("afk's own sessions, under the shared hub's terms", () => {
  let platform: Awaited<ReturnType<typeof createProduct>>;
  beforeEach(async () => {
    const devSquad = await createClient(`Dev Squad ${(n += 1)}`);
    platform = await createProduct(`Platform ${n}`, { clientId: devSquad.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
  });
  afterEach(() => {
    if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
    else process.env.AFK_HISTORY_PLATFORM = platformSlug;
  });

  it("reads another client's todo, and the read is in that client's log", async () => {
    const b = await aBoard();
    const afk = await productTools(platform.id, (await createSession("product", platform.id, "afk exploration")).id);
    expect(JSON.parse(await call(afk, "read_todo", { todo_id: b.theirTodo.ref })).title).toBe("Their work");
    const log = await afkReadsOf(b.other.id);
    expect(log.map((r) => [r.kind, r.what])).toEqual([["read", `Read todo ${b.theirTodo.ref}`]]);
    expect(await afkReadsOf(b.acme.id)).toEqual([]);
  });

  it("edits across clients, so its sessions hear a parked Do there (AFK-14265)", async () => {
    expect(await editsAcross(platform.id)).toBe(true);
  });

  it("edits only what an afk session filed, and logs the edit", async () => {
    const b = await aBoard();
    const session = await createSession("product", platform.id, "afk exploration");
    const afk = await productTools(platform.id, session.id);
    await expect(call(afk, "edit_todo", { todo_id: b.theirTodo.ref, old_string: "theirs", new_string: "afk's" })).rejects.toThrow(
      /may change/,
    );
    const filed = JSON.parse(await call(afk, "add_todo", { title: "afk's finding", body: "general finding", product_id: b.theirs.id }));
    await call(afk, "edit_todo", { todo_id: filed.ref, old_string: "general", new_string: "a general" });
    expect((await afkReadsOf(b.other.id)).map((r) => r.kind)).toContain("edit");
  });
});

/**
 * An epic is under its home product's reach (AFK-1494): an exploration may set a
 * todo's epic (AFK-1317, narrowed by AFK-2929), but never to another client's, and the refusal
 * names no title; nor does a member here bring that epic into the briefing.
 */
describe("an epic", () => {
  async function epics() {
    const b = await aBoard();
    const theirEpic = await createEpic({ productId: b.theirs.id, title: "Their secret launch", creatorSessionId: null });
    const siblingEpic = await createEpic({ productId: b.sibling.id, title: "Sibling's deliverable", creatorSessionId: null });
    const own = await createTodo(b.mine.id, "Mine to place", BY_HUMAN);
    return { ...b, theirEpic, siblingEpic, own };
  }

  it("of another client's is refused to add_todo, update_todo and update_epic, and its title never told", async () => {
    const b = await epics();
    for (const run of [
      () => call(b.tools, "add_todo", { title: "Into theirs", epic: b.theirEpic.ref }),
      () => call(b.tools, "update_todo", { todo_id: b.own.ref, epic: b.theirEpic.ref }),
      () => call(b.tools, "update_epic", { epic: b.theirEpic.ref, title: "Renamed" }),
    ]) {
      const message = await run().then(() => "allowed", (e: Error) => e.message);
      expect(message).toMatch(/outside what this session may read/);
      expect(message).not.toContain("Their secret launch");
    }
    expect((await getTodo(b.own.id))!.epicId).toBeNull();
  });

  it("on another of its own client's products is joined", async () => {
    const b = await epics();
    expect(JSON.parse(await call(b.tools, "add_todo", { title: "Into the sibling's", epic: b.siblingEpic.ref })).epic).toBe(b.siblingEpic.ref);
    await call(b.tools, "update_todo", { todo_id: b.own.ref, epic: b.siblingEpic.ref });
    expect((await getTodo(b.own.id))!.epicId).toBe(b.siblingEpic.id);
  });

  /* AFK-2721: joining writes into the home's epic, so a grant to read its
     product is not enough; one that edits is. */
  it("of another client's is joined only once that client's grant edits its product", async () => {
    const b = await epics();
    const read = await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    for (const run of [
      () => call(b.tools, "add_todo", { title: "Into theirs", epic: b.theirEpic.ref }),
      () => call(b.tools, "update_todo", { todo_id: b.own.ref, epic: b.theirEpic.ref }),
    ]) {
      await expect(run()).rejects.toThrow(/outside what this session may change/);
    }
    expect((await getTodo(b.own.id))!.epicId).toBeNull();
    await revokeGrant(read.id, b.other.id, "Avery");
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, edit: true, givenBy: "Avery" });
    await call(b.tools, "update_todo", { todo_id: b.own.ref, epic: b.theirEpic.ref });
    expect((await getTodo(b.own.id))!.epicId).toBe(b.theirEpic.id);
  });

  /* AFK-2929: a Do's draft names no epic at all, so none of another client's either. */
  it("is never named on a Do's draft", async () => {
    const b = await epics();
    const spec = { title: "Loose", epic: b.siblingEpic.ref } as unknown as Parameters<typeof draftedTodo>[0];
    expect((await draftedTodo(spec, "found", b.own)).epic).toBeNull();
  });

  /* AFK-2721: an epic read whole names a member, and its filer's plans, only
     where the reader reads that member's product. */
  it("read whole counts a member it can't read, and names neither its title nor its filer's plans", async () => {
    const b = await epics();
    const ours = await createEpic({ productId: b.mine.id, title: "Our launch", creatorSessionId: null });
    const theirSession = await createSession("product", b.theirs.id, "Their exploration");
    await createDoc({ sessionId: theirSession.id, plan: true }, "Their private plan", "…");
    const joined = await createTodo(b.theirs.id, "Their joined work", { creator: "agent", sessionId: theirSession.id });
    await setTodoEpic(BY_PLATFORM, joined.id, ours.id);
    await setTodoEpic(BY_PLATFORM, b.own.id, ours.id);

    const read = async () => JSON.parse(await call(b.tools, "read_todo", { todo_id: ours.ref }));
    const cut = await read();
    expect(cut.members.map((m: { ref: string }) => m.ref)).toEqual([b.own.ref]);
    expect(cut.hiddenMembers).toBe(1);
    expect(cut.drawnBy).toEqual([]);
    const said = JSON.stringify(cut);
    for (const secret of ["Their joined work", joined.ref, "Their private plan", "Their exploration", theirSession.id]) {
      expect(said).not.toContain(secret);
    }

    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    const whole = await read();
    expect(whole).not.toHaveProperty("hiddenMembers");
    expect(whole.members.map((m: { title: string }) => m.title)).toContain("Their joined work");
    expect(whole.drawnBy[0]).toMatchObject({ title: "Their exploration", plans: [{ title: "Their private plan" }] });
  });

  it("of another client's stays out of the briefing though a member is here, until a grant", async () => {
    const b = await epics();
    for (const epic of [b.theirEpic, b.siblingEpic]) {
      await setTodoEpic(BY_PLATFORM, (await createTodo(b.mine.id, "member here", BY_HUMAN)).id, epic.id);
    }
    const briefing = await assembleProductContext(b.mine.id, { epics: true });
    expect(briefing).toContain("Sibling's deliverable");
    expect(briefing).not.toContain("Their secret launch");
    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    expect(await assembleProductContext(b.mine.id, { epics: true })).toContain("Their secret launch");
  });
});

/* AFK-2738: an exploration may file onto, and draw an epic on, any list;
   read whole, it names only what sits on a product the reader reads. */
describe("an exploration read whole", () => {
  it("counts what it filed and drew on a product the reader can't read, and names neither, until a grant", async () => {
    const b = await aBoard();
    const exploration = await createSession("product", b.mine.id, "Our exploration");
    const agent = { creator: "agent" as const, sessionId: exploration.id };
    const here = await createTodo(b.mine.id, "Our filed work", agent);
    const there = await createTodo(b.theirs.id, "Their filed work", agent);
    const theirEpic = await createEpic({ productId: b.theirs.id, title: "Their drawn launch", creatorSessionId: exploration.id });

    const read = async () => JSON.parse(await call(b.tools, "read_todo", { todo_id: exploration.ref! }));
    const cut = await read();
    expect(cut.filed.map((t: { ref: string }) => t.ref)).toEqual([here.ref]);
    expect(cut.hiddenFiled).toBe(1);
    expect(cut.epics).toEqual([]);
    expect(cut.hiddenEpics).toBe(1);
    const said = JSON.stringify(cut);
    for (const secret of ["Their filed work", there.ref, "Their drawn launch", theirEpic.ref]) {
      expect(said).not.toContain(secret);
    }

    await giveGrant({ readerProductId: b.mine.id, ownerClientId: b.other.id, width: "product", productId: b.theirs.id, givenBy: "Avery" });
    const whole = await read();
    expect(whole).not.toHaveProperty("hiddenFiled");
    expect(whole).not.toHaveProperty("hiddenEpics");
    expect(whole.filed.map((t: { ref: string; title: string }) => [t.ref, t.title])).toContainEqual([there.ref, "Their filed work"]);
    expect(whole.epics).toMatchObject([{ ref: theirEpic.ref, title: "Their drawn launch" }]);
  });
});
