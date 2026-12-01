import { afterEach, describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { publishDesign } from "@/lib/store/bound/designs";
import { createDoc } from "@/lib/store/bound/docs";
import { createEpic } from "@/lib/store/bound/epics";
import { createProduct, setProductStatus } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { TextTool } from "../harness-tool";
import { DATED_PAGE } from "../explorations";
import { decodeSessionCursor } from "../session-pages";
import { listExplorationsTools } from "./explorations-list";

/**
 * list_explorations (AFK-10237): a product's explorations over a window,
 * each with what it made, cut to what the reader reaches.
 */

const platformSlug = process.env.AFK_HISTORY_PLATFORM;
afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

let n = 0;
const tick = () => new Promise((r) => setTimeout(r, 15));
const now = async () => {
  await tick();
  const at = new Date().toISOString();
  await tick();
  return at;
};

function lister(productId: string, sessionId: string) {
  const [tool] = listExplorationsTools({ productId, sessionId });
  return async (args: { since: string; until?: string; product_id?: string; before?: string }) =>
    JSON.parse(await (tool as TextTool).run(args as never));
}

async function aBoard() {
  const acme = await createClient(`Acme ${(n += 1)}`);
  const globex = await createClient(`Globex ${n}`);
  const mine = await createProduct(`Mine ${n}`, { clientId: acme.id });
  const sibling = await createProduct(`Sibling ${n}`, { clientId: acme.id });
  const theirs = await createProduct(`Theirs ${n}`, { clientId: globex.id });
  const reader = await createSession("product", mine.id, "the reader");
  return { acme, globex, mine, sibling, theirs, reader };
}

describe("list_explorations", () => {
  it("lists the explorations active at any point in the window, newest first, and none active only before or born after it", async () => {
    const b = await aBoard();
    const before = await createSession("product", b.mine.id, "active only before");
    await appendSessionEvent(before.id, "user_input", { text: "An old idea" });
    const through = await createSession("product", b.mine.id, "worked right through");
    await appendSessionEvent(through.id, "user_input", { text: "A long idea" });
    const since = await now();
    const inside = await createSession("product", b.mine.id, "started inside");
    await appendSessionEvent(inside.id, "user_input", { text: "x".repeat(400) });
    const until = await now();
    const after = await createSession("product", b.mine.id, "born after");
    await appendSessionEvent(after.id, "user_input", { text: "Later" });
    await appendSessionEvent(through.id, "user_input", { text: "Still at it" });

    const got = await lister(b.mine.id, b.reader.id)({ since, until });
    expect(got.explorations.map((x: { title: string }) => x.title)).toEqual(["started inside", "worked right through"]);
    const [first, second] = got.explorations;
    expect(first).toMatchObject({ ref: inside.ref, sessionId: inside.id, place: expect.stringMatching(/^(open|delivering|done)$/) });
    expect(first.prompt).toHaveLength(300);
    expect(first.createdAt <= until && first.lastActivityAt >= since).toBe(true);
    expect(second.prompt).toBe("A long idea");
    expect(second.createdAt < since && second.lastActivityAt > until).toBe(true);
    expect(got.before).toBeUndefined();
    // Without `until`, the window runs to now: the one born after the bound is listed then.
    const open = await lister(b.mine.id, b.reader.id)({ since });
    expect(open.explorations.map((x: { title: string }) => x.title)).toEqual(["born after", "started inside", "worked right through"]);
  });

  it("shows what each filed, created, kept and drew, counting only what it filed onto a product the reader can't read", async () => {
    const b = await aBoard();
    const since = await now();
    const x = await createSession("product", b.mine.id, "files things");
    await appendSessionEvent(x.id, "user_input", { text: "Plan it" });
    const filedBy = { creator: "agent" as const, sessionId: x.id };
    const here = await createTodo(b.mine.id, "Here", filedBy);
    const there = await createTodo(b.sibling.id, "On the sibling", filedBy);
    await createTodo(b.theirs.id, "Another client's", filedBy);
    const epic = await createEpic({ productId: b.mine.id, title: "The deliverable", creatorSessionId: x.id });
    await createEpic({ productId: b.theirs.id, title: "Their deliverable", creatorSessionId: x.id });
    const plan = await createDoc({ sessionId: x.id, plan: true }, "The plan", "# Plan", "", x.id);
    const record = await createDoc({ sessionId: x.id, record: true }, "The record", "# Record", "", x.id);
    const draft = await createDoc({ sessionId: x.id }, "A draft", "# Draft", "", x.id);
    await createDoc({ productId: b.mine.id }, "Not its own", "# Product", "", x.id);
    const manifest = { title: "Screens", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] };
    const { design } = await publishDesign({ owner: { sessionId: x.id }, manifest, files: [], note: "x", sessionId: x.id });
    // A design another client's product owns, which it only versioned: counted, never named.
    const { design: theirDesign } = await publishDesign({ owner: { productId: b.theirs.id }, manifest: { ...manifest, title: "Their screens" }, files: [], note: "x", sessionId: null });
    await publishDesign({ designId: theirDesign.id, manifest: { ...manifest, title: "Their screens" }, files: [], note: "v2", sessionId: x.id });

    const [got] = (await lister(b.mine.id, b.reader.id)({ since })).explorations;
    expect(got.filed).toEqual([
      { ref: here.ref, title: "Here", state: "open", outcome: null },
      { ref: there.ref, product: b.sibling.name, title: "On the sibling", state: "open", outcome: null },
    ]);
    expect(got.hiddenFiled).toBe(1);
    expect(got.epics).toEqual([{ ref: epic.ref, title: "The deliverable" }]);
    expect(got.hiddenEpics).toBe(1);
    expect(got.documents).toEqual(
      expect.arrayContaining([
        { id: plan.id, title: "The plan", kind: "plan" },
        { id: record.id, title: "The record", kind: "record" },
        { id: draft.id, title: "A draft", kind: "draft" },
      ]),
    );
    expect(got.documents).toHaveLength(3);
    expect(got.designs).toEqual([{ id: design.id, title: "Screens" }]);
    expect(got.hiddenDesigns).toBe(1);
  });

  it("reads a product the session reaches, and refuses another client's, a kept-apart sibling's, an archived one's and afk's own from off afk", async () => {
    const b = await aBoard();
    const since = await now();
    const x = await createSession("product", b.sibling.id, "on the sibling");
    await appendSessionEvent(x.id, "user_input", { text: "Hello" });
    const read = lister(b.mine.id, b.reader.id);
    const got = await read({ since, product_id: b.sibling.id });
    expect(got.product).toBe(b.sibling.name);
    expect(got.explorations.map((e: { title: string }) => e.title)).toEqual(["on the sibling"]);
    await expect(read({ since, product_id: b.theirs.id })).rejects.toThrow(/outside what this session may read/);
    await expect(read({ since, product_id: "no-such-product" })).rejects.toThrow(/outside what this session may read/);
    await updateClient(b.acme.id, { productsApart: true });
    await expect(read({ since, product_id: b.sibling.id })).rejects.toThrow(/outside what this session may read/);
    await updateClient(b.acme.id, { productsApart: false });
    await setProductStatus(b.sibling.id, "archived");
    await expect(read({ since, product_id: b.sibling.id })).rejects.toThrow(/is archived/);
    const platform = await createProduct(`Platform ${n}`, { clientId: b.acme.id });
    process.env.AFK_HISTORY_PLATFORM = platform.slug;
    await expect(read({ since, product_id: platform.id })).rejects.toThrow(/afk's own explorations are listed only to afk's own sessions/);
    const own = await createSession("product", platform.id, "afk's own reader");
    expect((await lister(platform.id, own.id)({ since })).explorations.map((e: { title: string }) => e.title)).toEqual(["afk's own reader"]);
  });

  it(`comes ${DATED_PAGE} to a page, and before reads the page before`, async () => {
    const b = await aBoard();
    const since = await now();
    const made = [];
    for (let i = 0; i < DATED_PAGE + 1; i++) made.push(await createSession("product", b.sibling.id, `Exploration ${i}`));
    const read = lister(b.mine.id, b.reader.id);
    const first = await read({ since, product_id: b.sibling.id });
    expect(first.explorations).toHaveLength(DATED_PAGE);
    expect(first.explorations[0].title).toBe(`Exploration ${DATED_PAGE}`);
    expect(decodeSessionCursor(first.before)).not.toBeNull();
    const second = await read({ since, product_id: b.sibling.id, before: first.before });
    expect(second.explorations.map((e: { title: string }) => e.title)).toEqual(["Exploration 0"]);
    expect(second.before).toBeUndefined();
    await expect(read({ since, product_id: b.sibling.id, before: "nonsense" })).rejects.toThrow(/not a token a page of this tool gave/);
  });

  it("refuses a Do, and is served nothing past its seat check", async () => {
    const b = await aBoard();
    const todo = await createTodo(b.mine.id, "Gets built", BY_HUMAN);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await expect(lister(b.mine.id, doRow.id)({ since: "2026-01-01T00:00:00Z" })).rejects.toThrow(/^list_explorations serves explorations and roles/);
  });
});
