import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DOC_SPLIT_AT, explorationDocsTools, roleDocsTools, todoDocsTools } from "./docs";
import type { ApprovePolicy } from "../session-channels";
import { clientDocsTools } from "./surfaces";
import { getAmendment, listPendingAmendments, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc, docsTouchedBy, getDoc, listDocsForProduct, setDocAccepted, signedDocFor, updateDoc } from "@/lib/store/bound/docs";
import { createEpic } from "@/lib/store/bound/epics";
import { createProduct, listOpenHolds, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type AmendedDocument } from "@/lib/domain/amendments";
import { SIGNED_ROLE_DOCS } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { settlePendingAmendment } from "@/lib/amendments";
import type { HarnessTool, TextTool } from "../harness-tool";
import { passPlanDraft } from "@/lib/plan-verify-testing";
import { countStatements } from "@/lib/store/connection";

/**
 * Where a document lands, and where it can be moved to.
 *
 * Worth its own test because the choice is invisible in everything but the
 * owner triple the result echoes — a document created at the wrong altitude
 * looks exactly like one created at the right one until someone goes looking
 * for it where it isn't. Nothing refuses an altitude any more (AFK-19), so
 * the default and the move are the whole of the mechanism.
 */

// Every tool this file exercises returns prose; `read_asset`, the one
// that does not, has its own suite.
function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}

async function create(
  tools: HarnessTool[],
  args: {
    title: string;
    content?: string;
    product_id?: string;
    todo_id?: string;
    epic_id?: string;
    session_id?: string;
    draft?: boolean;
    record?: boolean;
  },
): Promise<{
  id: string;
  productId?: string;
  todoId?: string;
  clientId?: string;
  epicId?: string;
}> {
  const result = await tool(tools, "create_doc").run({
    content: "",
    ...args,
  } as never);
  return JSON.parse(result);
}

let n = 0;

/** A document's acceptance as its columns hold it: no reader of the app's needs the person, so the suite reads them itself. */
async function acceptanceOf(docId: string): Promise<{ at: string | null; by: string | null; name: string | null }> {
  type Conn = { db: { prepare(sql: string): { get(...a: unknown[]): Promise<unknown> } } };
  const conn = (globalThis as unknown as { __afkConnection: Conn }).__afkConnection;
  return (await conn.db
    .prepare(
      `SELECT accepted_at AS "at", accepted_by_person_id AS "by", accepted_by_person_name AS "name" FROM documents WHERE id = ?`,
    )
    .get(docId)) as { at: string | null; by: string | null; name: string | null };
}

const titles = (docs: { title: string }[]) => docs.map((d) => d.title);

/** A signed document as a person's Accept leaves it: its role's, under its title, stamped accepted. */
async function signedDoc(productId: string, role: AmendedDocument, content: string): Promise<{ id: string }> {
  const doc = await createDoc({ productId, roleJob: role }, SIGNED_ROLE_DOCS[role]!, content);
  await setDocAccepted(doc.id, true);
  return { id: doc.id };
}

async function aTodo() {
  // A fresh name each time: product names are unique and the file shares one
  // store.
  const product = await createProduct(`A product ${++n}`);
  return { product, todo: await createTodo(product.id, "Build the thing", BY_HUMAN) };
}

describe("the todo surface", () => {
  it("writes to the product's tree by default", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);

    const { id, productId } = await create(tools, { title: "Findings so far" });

    expect(productId).toBe(product.id);
    expect((await getDoc(id))!.productId).toBe(product.id);
    expect((await getDoc(id))!.todoId).toBeNull();
  });

  it("attaches to its own todo when named", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);

    const { id, todoId } = await create(tools, {
      title: "The seam",
      todo_id: todo.id,
    });

    expect(todoId).toBe(todo.id);
    expect((await getDoc(id))!.todoId).toBe(todo.id);
    expect((await getDoc(id))!.productId).toBeNull();
  });

  /* The AFK-71 case: a pass that files a piece of work wants to hang the
     design off the todo it has just created, not off whichever todo the
     filing session happened to be attached to. */
  it("attaches to a todo it does not own, by ref", async () => {
    const mine = await aTodo();
    const theirs = await aTodo();
    const tools = await todoDocsTools(mine.product.id, mine.todo.id);

    const { id } = await create(tools, {
      title: "Their design",
      todo_id: theirs.todo.ref,
    });

    expect((await getDoc(id))!.todoId).toBe(theirs.todo.id);
  });

  it("says which todo it could not find, and how to name one", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);

    await expect(
      create(tools, { title: "x", todo_id: "ZZZ-999" }),
    ).rejects.toThrow("no todo ZZZ-999");
  });

  it("refuses two owners at once rather than silently picking one", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);

    await expect(
      create(tools, { title: "x", todo_id: todo.id, product_id: product.id }),
    ).rejects.toThrow(
      "at most one of product_id, client_id or todo_id",
    );
  });

  /* AFK-206: the session owner is retired, and a caller still naming it hears
     so rather than having the argument stripped and the document land in the
     tree. */
  it("refuses session_id, and points at todo_id", async () => {
    const { product, todo } = await aTodo();
    const doing = await createSession("todo", todo.id, `do ${todo.ref}`, "do");
    const tools = await todoDocsTools(product.id, todo.id);

    await expect(
      create(tools, { title: "x", session_id: doing.id }),
    ).rejects.toThrow("create_doc takes no session_id owner");
    await expect(
      create(tools, { title: "x", session_id: doing.id }),
    ).rejects.toThrow("todo_id");
  });

  /* AFK-234: drafts are an exploration's alone. */
  it("offers no drafts", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    expect(tool(tools, "create_doc").schema).not.toHaveProperty("draft");
  });

  /* AFK-1315 (ADR 0089): an epic owns no documents. Every surface still
     declares epic_id, so a session told to name one hears where a plan lives
     rather than having the argument stripped and its plan land in the tree. */
  it("refuses epic_id on every doc tool, saying where a plan lives", async () => {
    const { product, todo } = await aTodo();
    const epic = await createEpic({ productId: product.id, title: "Tap to pay" });
    const doc = await createDoc({ productId: product.id }, "Overview", "");
    const tools = await todoDocsTools(product.id, todo.id);

    for (const [name, args] of [
      ["create_doc", { title: "The plan", content: "", epic_id: epic.ref }],
      ["move_doc", { doc_id: doc.id, epic_id: epic.ref }],
      ["list_docs", { epic_id: epic.ref }],
      ["search_docs", { query: "plan", epic_id: epic.ref }],
      ["publish_design", { dir: "/nowhere", note: "x", epic_id: epic.ref }],
      ["move_design", { design: "nothing", epic_id: epic.ref }],
    ] as const) {
      await expect(tool(tools, name).run(args as never), name).rejects.toThrow(
        "epic_id is refused: an epic has no documents or designs",
      );
    }
    expect((await getDoc(doc.id))!.productId).toBe(product.id);
  });

  it("takes no session_id when reading", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    for (const name of ["list_docs", "search_docs"]) {
      expect(tool(tools, name).schema).not.toHaveProperty("session_id");
      // Declared only to be refused (AFK-1315).
      expect(tool(tools, name).schema).toHaveProperty("epic_id");
    }
  });

  it("lists both altitudes apart, so which is which is never guessed", async () => {
    const { product, todo } = await aTodo();
    await createDoc({ todoId: todo.id }, "The seam", "");
    await createDoc({ productId: product.id }, "Overview", "");
    const tools = await todoDocsTools(product.id, todo.id);

    const listed = JSON.parse(await tool(tools, "list_docs").run({} as never));

    expect(listed.todo.documents.map((d: { title: string }) => d.title)).toEqual([
      "The seam",
    ]);
    expect(listed.product.documents.map((d: { title: string }) => d.title)).toEqual([
      "Overview",
    ]);
  });

  it("lists another todo's attachments when it names one", async () => {
    const mine = await aTodo();
    const theirs = await aTodo();
    await createDoc({ todoId: theirs.todo.id }, "Their seam", "");
    const tools = await todoDocsTools(mine.product.id, mine.todo.id);

    const listed = JSON.parse(
      await tool(tools, "list_docs").run({ todo_id: theirs.todo.ref } as never),
    );

    expect(listed.documents.map((d: { title: string }) => d.title)).toEqual([
      "Their seam",
    ]);
  });
});

async function anExploration() {
  const product = await createProduct(`A product ${++n}`);
  return {
    product,
    session: await createSession("product", product.id, "Plan tap to pay"),
  };
}

describe("the exploration surface", () => {
  /* The default AFK-156 declined to flip: most explorations that write
     anything write canon. */
  it("writes to the product's tree by default", async () => {
    const { product, session } = await anExploration();
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const { id, productId } = await create(tools, {
      title: "What the URLs are",
    });

    expect(productId).toBe(product.id);
    expect((await getDoc(id))!.sessionId).toBeNull();
  });

  it("refuses to keep a plan on itself", async () => {
    const { product, session } = await anExploration();
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    await expect(
      create(tools, { title: "The design", session_id: session.id }),
    ).rejects.toThrow("draft: true");
  });

  /* AFK-234: a proposal still being worked out is kept on the exploration,
     asked for outright; AFK-1315: make_plan makes it the plan where it is,
     id unchanged, and it never goes to an epic. */
  it("keeps a draft on itself when asked, and make_plan makes it the plan", async () => {
    const { product, session } = await anExploration();
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const made = JSON.parse(
      await tool(tools, "create_doc").run({
        title: "Tap to pay, roughly",
        content: "",
        draft: true,
      } as never),
    );

    expect(made).toMatchObject({ sessionId: session.id, draft: true });
    expect((await getDoc(made.id))!.sessionId).toBe(session.id);
    expect((await getDoc(made.id))!.productId).toBeNull();
    expect(await docsTouchedBy(session.id)).toMatchObject([{ doc: { id: made.id }, written: true }]);

    await passPlanDraft(product.id, session.id, { docId: made.id });
    const planned = JSON.parse(await tool(tools, "make_plan").run({ doc_id: made.id } as never));
    expect(planned).toMatchObject({ id: made.id, sessionId: session.id, plan: true });
    const doc = (await getDoc(made.id))!;
    expect(doc).toMatchObject({ sessionId: session.id, plan: true, record: false });

    const listed = JSON.parse(await tool(tools, "list_docs").run({} as never));
    expect(titles(listed.plans.documents)).toEqual(["Tap to pay, roughly"]);
    expect(listed.drafts.documents).toEqual([]);
  });

  it("makes only its own drafts its plan", async () => {
    const { product, session } = await anExploration();
    const other = await anExploration();
    const theirs = await createDoc({ sessionId: other.session.id }, "Theirs", "");
    const record = await createDoc({ sessionId: session.id, record: true }, "A review", "");
    const tree = await createDoc({ productId: product.id }, "Overview", "");
    const tools = explorationDocsTools({ productId: product.id }, session.id);
    const make = (doc_id: string) => tool(tools, "make_plan").run({ doc_id } as never);

    await expect(make(theirs.id)).rejects.toThrow("not one of this exploration's own documents");
    await expect(make(tree.id)).rejects.toThrow("not one of this exploration's own documents");
    await expect(make(record.id)).rejects.toThrow("is a record of this pass");
    await expect(tool(tools, "make_plan").run({} as never)).rejects.toThrow("name one draft");
  });

  it("refuses a draft that also names an owner", async () => {
    const { product, session } = await anExploration();
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    await expect(
      create(tools, { title: "x", draft: true, product_id: product.id }),
    ).rejects.toThrow("not both");
  });

  /* AFK-100: the other thing a session keeps. An architecture review is
     finished when it is written and true of one day, so it belongs on the pass
     and not in a tree that is canonical about the codebase as it stands. */
  it("keeps a record on itself when asked, apart from a draft", async () => {
    const { product, session } = await anExploration();
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const made = await create(tools, {
      title: "2026-09-18 architecture review",
      record: true,
    });

    expect(made).toMatchObject({ sessionId: session.id, record: true });
    const doc = (await getDoc(made.id))!;
    expect(doc.sessionId).toBe(session.id);
    expect(doc.productId).toBeNull();
    expect(doc.record).toBe(true);

    const listed = JSON.parse(await tool(tools, "list_docs").run({} as never));
    expect(titles(listed.records.documents)).toEqual(["2026-09-18 architecture review"]);
    expect(listed.drafts.documents).toEqual([]);
  });

  it("refuses a record that also names an owner, or that is also a draft", async () => {
    const { product, session } = await anExploration();
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    await expect(
      create(tools, { title: "x", record: true, product_id: product.id }),
    ).rejects.toThrow("not both");
    await expect(
      create(tools, { title: "x", record: true, draft: true }),
    ).rejects.toThrow("one or the other");
  });

  it("lists and finds its own drafts, and nobody else's", async () => {
    const { product, session } = await anExploration();
    const other = await anExploration();
    await createDoc({ sessionId: session.id }, "Mine", "a sketch of refunds");
    await createDoc({ sessionId: other.session.id }, "Theirs", "a sketch of refunds");
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const listed = JSON.parse(await tool(tools, "list_docs").run({} as never));
    expect(titles(listed.drafts.documents)).toEqual(["Mine"]);

    const hits = JSON.parse(
      await tool(tools, "search_docs").run({ query: "refunds" } as never),
    );
    expect(hits).toMatchObject([{ title: "Mine", sessionId: session.id }]);
  });

  /* AFK-100: once a pass's review lives on the pass, an everywhere-search is
     how the next one finds its predecessors — and every pass is called
     "Codebase pass · <date>", which names no codebase. So a session-owned
     hit says which product that session ran on, or two products' reviews come
     back indistinguishable. */
  it("names the product a session-owned hit ran on, searching everywhere", async () => {
    const { product, session } = await anExploration();
    const other = await anExploration();
    await createDoc({ sessionId: session.id, record: true }, "A review", "the seams that leak");
    await createDoc({ sessionId: other.session.id, record: true }, "Another review", "the seams that leak");
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const hits = JSON.parse(
      await tool(tools, "search_docs").run({ query: "seams", everywhere: true } as never),
    );

    expect(hits).toHaveLength(2);
    expect(hits.map((h: { sessionOn: string }) => h.sessionOn).sort()).toEqual(
      [product.name, other.product.name].sort(),
    );
    expect(hits[0].sessionTitle).toBe("Plan tap to pay");
  });

  /* A revived exploration finds its plan without being told a ref
     (AFK-1315): its drafts, plans and records apart, and nobody else's. */
  it("lists its drafts, plans and records apart from the tree's", async () => {
    const { product, session } = await anExploration();
    const other = await anExploration();
    await createDoc({ sessionId: session.id }, "Half a thought", "");
    await createDoc({ sessionId: session.id, plan: true }, "The plan", "");
    await createDoc({ sessionId: session.id, record: true }, "The review", "");
    await createDoc({ sessionId: other.session.id, plan: true }, "Not mine", "");
    await createDoc({ productId: product.id }, "Overview", "");
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const listed = JSON.parse(await tool(tools, "list_docs").run({} as never));

    expect(Object.keys(listed)).toEqual(["drafts", "plans", "records", "product"]);
    expect(titles(listed.drafts.documents)).toEqual(["Half a thought"]);
    expect(titles(listed.plans.documents)).toEqual(["The plan"]);
    expect(titles(listed.records.documents)).toEqual(["The review"]);
    expect(titles(listed.product.documents)).toEqual(["Overview"]);
  });

  it("finds its plans without naming them, and says whose they are", async () => {
    const { product, session } = await anExploration();
    await createDoc({ sessionId: session.id, plan: true }, "The design", "Tap to pay on the arm-worn tills");
    const tools = explorationDocsTools({ productId: product.id }, session.id);

    const hits = JSON.parse(
      await tool(tools, "search_docs").run({ query: "arm-worn" } as never),
    );

    expect(hits).toMatchObject([{ sessionId: session.id, plan: true }]);
  });

  it("is what a client's session gets too, beside the client's own tree", async () => {
    const client = await createClient(`A client ${++n}`);
    const session = await createSession("client", client.id, "Plan the engagement");
    await createDoc({ sessionId: session.id, plan: true }, "The plan", "");
    await createDoc({ clientId: client.id }, "Contacts", "");
    const tools = clientDocsTools(client.id, session.id);

    const listed = JSON.parse(await tool(tools, "list_docs").run({} as never));

    expect(titles(listed.plans.documents)).toEqual(["The plan"]);
    expect(titles(listed.client.documents)).toEqual(["Contacts"]);
  });
});

describe("move_doc", () => {
  async function move(tools: HarnessTool[], args: object) {
    return JSON.parse(await tool(tools, "move_doc").run(args as never));
  }

  /* A client product's case, in one call instead of a hand-written UPDATE on
     ~/.afk/afk.db: a document written at one altitude, moved to the one it
     belongs at. */
  it("moves a document from a product's tree onto a todo", async () => {
    const { product, todo } = await aTodo();
    const doc = await createDoc({ productId: product.id }, "The design", "");
    const tools = await todoDocsTools(product.id, todo.id);

    const result = await move(tools, { doc_id: doc.id, todo_id: todo.ref });

    expect(result.from).toEqual({ productId: product.id });
    expect(result.to).toEqual({ todoId: todo.id });
    expect((await getDoc(doc.id))!.productId).toBeNull();
    expect((await getDoc(doc.id))!.todoId).toBe(todo.id);
  });

  it("moves it back the other way, and files it on arrival", async () => {
    const { product, todo } = await aTodo();
    const doc = await createDoc({ todoId: todo.id }, "Now canonical", "");
    const tools = await todoDocsTools(product.id, todo.id);

    await move(tools, {
      doc_id: doc.id,
      product_id: product.id,
      folder: "architecture",
    });

    expect((await getDoc(doc.id))!.todoId).toBeNull();
    expect((await getDoc(doc.id))!.productId).toBe(product.id);
    expect((await getDoc(doc.id))!.folder).toBe("architecture");
  });

  /* The id is what a `doc:` link carries, and a move that minted a new one
     would strand every link pointing at the document. */
  it("keeps the id, so doc: links survive", async () => {
    const { product, todo } = await aTodo();
    const doc = await createDoc({ productId: product.id }, "Linked to", "");
    const tools = await todoDocsTools(product.id, todo.id);

    const result = await move(tools, { doc_id: doc.id, todo_id: todo.id });

    expect(result.id).toBe(doc.id);
  });

  /* AFK-100: the door swings both ways now, and a document arriving on a
     session is a record by default — which is what a misplaced architecture
     review is. Any session, not only the caller's: the pass that wrote one has
     usually long ended. */
  it("moves a document onto any session, as a record", async () => {
    const { product, todo } = await aTodo();
    const pass = await createSession("product", product.id, "Codebase pass · 18 Sep 2026");
    const doc = await createDoc({ productId: product.id }, "2026-09-18 architecture review", "");
    const tools = await todoDocsTools(product.id, todo.id);

    const result = await move(tools, { doc_id: doc.id, session_id: pass.id });

    expect(result.from).toEqual({ productId: product.id });
    expect(result.to).toEqual({ sessionId: pass.id, record: true });
    const moved = (await getDoc(doc.id))!;
    expect(moved.productId).toBeNull();
    expect(moved.sessionId).toBe(pass.id);
    expect(moved.record).toBe(true);
  });

  it("keeps it a draft when told record: false, and drops the flag on the way out", async () => {
    const { product, todo } = await aTodo();
    const session = await createSession("product", product.id, "Plan tap to pay");
    const doc = await createDoc({ productId: product.id }, "Half a thought", "");
    const tools = await todoDocsTools(product.id, todo.id);

    const onto = await move(tools, { doc_id: doc.id, session_id: session.id, record: false });
    expect(onto.to).toEqual({ sessionId: session.id, draft: true });
    expect((await getDoc(doc.id))!.record).toBe(false);

    await move(tools, { doc_id: doc.id, session_id: session.id });
    expect((await getDoc(doc.id))!.record).toBe(true);

    await move(tools, { doc_id: doc.id, todo_id: todo.id });
    expect((await getDoc(doc.id))!.record).toBe(false);
  });

  it("refuses a session that does not exist", async () => {
    const { product, todo } = await aTodo();
    const doc = await createDoc({ productId: product.id }, "Stuck", "");
    const tools = await todoDocsTools(product.id, todo.id);

    await expect(
      move(tools, { doc_id: doc.id, session_id: "no-such-session" }),
    ).rejects.toThrow("no session no-such-session");
  });

  it("says where to move it to when told nothing", async () => {
    const { product, todo } = await aTodo();
    const doc = await createDoc({ productId: product.id }, "Stuck", "");
    const tools = await todoDocsTools(product.id, todo.id);

    await expect(move(tools, { doc_id: doc.id })).rejects.toThrow(
      "pass one of product_id, client_id, todo_id or session_id",
    );
  });
});

/*
 * AFK-727. `edit_doc` applies its edit to content it read and writes the
 * whole of it back; the store holds that write to the content read, so an
 * edit landed in between is not undone, and the refused write records no
 * edit either.
 */
describe("an edit held to the content it was applied to", () => {
  it("refuses an edit made against stale content, and lands one made against the content as it is", async () => {
    const { product, todo } = await aTodo();
    const session = await createSession("todo", todo.id, "Editing");
    const doc = await createDoc({ productId: product.id }, "Shared", "one two");
    await updateDoc(doc.id, { content: "one two three" });
    expect(await updateDoc(doc.id, { content: "ONE two" }, session.id, { ifContent: "one two" })).toBeNull();
    expect((await getDoc(doc.id))!.content).toBe("one two three");
    expect(await docsTouchedBy(session.id)).toEqual([]);
    const written = await updateDoc(doc.id, { content: "ONE two three" }, session.id, { ifContent: "one two three" });
    expect(written!.content).toBe("ONE two three");
    expect((await docsTouchedBy(session.id)).map((t) => t.edits)).toEqual([1]);
  });
});

/* AFK-233: the session a surface is built for is recorded as the writer, and
   on each edit or move it makes; a surface with no session records nothing. */
describe("provenance", () => {
  it("records the writer, and each edit and move, of the session the surface is for", async () => {
    const { product, todo } = await aTodo();
    const session = await createSession("todo", todo.id, "Doing it");
    const tools = await todoDocsTools(product.id, todo.id, session.id);
    const made = await create(tools, { title: "Written here", content: "one" });
    expect((await getDoc(made.id))!.creatorSessionId).toBe(session.id);

    const theirs = await createDoc({ productId: product.id }, "Someone else's", "alpha");
    await tool(tools, "edit_doc").run({ doc_id: theirs.id, old_string: "alpha", new_string: "beta" } as never);
    await tool(tools, "update_doc").run({ doc_id: theirs.id, title: "Renamed" } as never);
    await tool(tools, "move_doc").run({ doc_id: theirs.id, todo_id: todo.id } as never);

    expect(
      (await docsTouchedBy(session.id)).map((t) => [t.doc.title, t.written, t.edits, t.moves]),
    ).toEqual([
      ["Written here", true, 0, 0],
      ["Renamed", false, 2, 1],
    ]);
    expect((await getDoc(theirs.id))!.creatorSessionId).toBeNull();
  });

  it("records nothing where the surface has no session", async () => {
    const client = await createClient(`Unrecorded ${++n}`);
    const tools = clientDocsTools(client.id);
    const made = await create(tools, { title: "By nobody" });
    expect((await getDoc(made.id))!.creatorSessionId).toBeNull();
  });

  it("records an exploration as the writer of what it puts in the tree", async () => {
    const product = await createProduct(`Explored ${++n}`);
    const session = await createSession("product", product.id, "Look around");
    const made = await create(explorationDocsTools({ productId: product.id }, session.id), {
      title: "What the URLs are",
    });
    expect((await getDoc(made.id))!.creatorSessionId).toBe(session.id);
  });
});

/*
 * AFK-372's *Documents a role owns*, AFK-374: a role-owned document is
 * excluded from the tree's listing and writable only by that role's own
 * session, on the product it is on. Reads reach it from anywhere, same as
 * every other document (adr/0012's rule, read across from todos).
 */
describe("a role's own documents", () => {
  // Most doc tools resolve synchronously and throw synchronously — wrapping
  // the call in an `async` function is what turns that throw into a
  // rejection `expect(...).rejects` can catch, the same way `create`/`move`
  // above do it by being declared `async` themselves.
  async function call(tools: HarnessTool[], name: string, args: object): Promise<string> {
    return tool(tools, name).run(args as never);
  }

  it("lands a role's create_doc among its own documents by default, apart from the tree", async () => {
    const product = await createProduct(`Role-owned ${++n}`);
    const pm = await createSession("product", product.id, "The product manager", "product_manager");
    const tools = roleDocsTools({ productId: product.id, roleJob: "product_manager" }, pm.id);

    const made = await create(tools, { title: "Roadmap" });

    expect((await getDoc(made.id))!.roleJob).toBe("product_manager");
    expect((await getDoc(made.id))!.productId).toBe(product.id);
    expect((await listDocsForProduct(product.id)).map((d) => d.title)).not.toContain("Roadmap");
    const listing = JSON.parse(await tool(tools, "list_docs").run({} as never));
    expect(titles(listing.own.documents)).toEqual(["Roadmap"]);
    expect(titles(listing.product.documents)).not.toContain("Roadmap");
  });

  /* AFK-707: the tech lead and the UX manager run the passes at every demo,
     and both skills write their review as a record on the pass. Before this
     the role surface had no `record` at all, and the review went to a todo
     or into the tree instead. */
  it("keeps a pass's review as a record on the role's own session, out of the tree", async () => {
    const product = await createProduct(`Role record ${++n}`);
    const lead = await createSession("product", product.id, "Codebase pass", "tech_lead");
    const tools = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id);

    const made = await create(tools, { title: "2026-10-11 architecture review", record: true });

    expect(made).toMatchObject({ sessionId: lead.id, record: true });
    const doc = (await getDoc(made.id))!;
    expect(doc.record).toBe(true);
    expect(doc.roleJob).toBeNull();
    expect(doc.creatorSessionId).toBe(lead.id);
    expect(titles(await listDocsForProduct(product.id))).not.toContain("2026-10-11 architecture review");
    const listing = JSON.parse(await tool(tools, "list_docs").run({} as never));
    expect(titles(listing.records.documents)).toEqual(["2026-10-11 architecture review"]);
    expect(titles(listing.own.documents)).toEqual([]);
    await expect(
      create(tools, { title: "x", record: true, product_id: product.id }),
    ).rejects.toThrow(/not both/);
    await expect(create(tools, { title: "x", draft: true })).rejects.toThrow(/keeps no drafts/);
  });

  /* AFK-11739: the role surface searched the tree as `roleJob: null`, which
     the store read as the tree alone once it honoured `roleJob` (AFK-10964),
     so a role's search lost every other role's documents. */
  it("searches every role's documents on the product, its own records and documents first, each once", async () => {
    const product = await createProduct(`Role search ${++n}`);
    const lead = await createSession("product", product.id, "Codebase pass", "tech_lead");
    const tools = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id);
    await create(tools, { title: "Pass review", content: "on the gauge", record: true });
    await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Lead lessons", "read the gauge first");
    await createDoc({ productId: product.id, roleJob: "delivery_lead" }, "Balance standard", "the gauge decides the tier");
    await createDoc({ productId: product.id }, "Overview", "the gauge on the board");
    const other = await createProduct(`Role search elsewhere ${++n}`);
    await createDoc({ productId: other.id, roleJob: "delivery_lead" }, "Their standard", "a gauge of theirs");

    const hits = JSON.parse(await tool(tools, "search_docs").run({ query: "gauge" } as never));

    expect(titles(hits).slice(0, 2)).toEqual(["Pass review", "Lead lessons"]);
    expect(titles(hits).slice(2).sort()).toEqual(["Balance standard", "Overview"]);
  });

  it("refuses update_doc, edit_doc, move_doc and delete_doc from a session doing a different job", async () => {
    const product = await createProduct(`Guarded ${++n}`);
    const pm = await createSession("product", product.id, "The product manager", "product_manager");
    const roadmap = await createDoc(
      { productId: product.id, roleJob: "product_manager" },
      "Roadmap",
      "milestone one",
    );
    const todo = await createTodo(product.id, "Unrelated work", BY_HUMAN);
    const outsider = await todoDocsTools(product.id, todo.id);

    await expect(
      call(outsider, "update_doc", { doc_id: roadmap.id, title: "Hijacked" }),
    ).rejects.toThrow(/product manager/i);
    await expect(
      call(outsider, "edit_doc", {
        doc_id: roadmap.id,
        old_string: "milestone one",
        new_string: "hijacked",
      }),
    ).rejects.toThrow(/product manager/i);
    await expect(
      call(outsider, "move_doc", { doc_id: roadmap.id, todo_id: todo.id }),
    ).rejects.toThrow(/product manager/i);
    await expect(
      call(outsider, "delete_doc", { doc_id: roadmap.id }),
    ).rejects.toThrow(/product manager/i);
    expect((await getDoc(roadmap.id))!.title).toBe("Roadmap");

    const roleTools = roleDocsTools(
      { productId: product.id, roleJob: "product_manager" },
      pm.id,
    );
    await call(roleTools, "update_doc", { doc_id: roadmap.id, title: "Renamed" });
    expect((await getDoc(roadmap.id))!.title).toBe("Renamed");
  });

  it("refuses the same role's session on a different product", async () => {
    const home = await createProduct(`Home ${++n}`);
    const elsewhere = await createProduct(`Elsewhere ${++n}`);
    const roadmap = await createDoc(
      { productId: home.id, roleJob: "product_manager" },
      "Roadmap",
      "",
    );
    const otherPm = await createSession(
      "product",
      elsewhere.id,
      "A different product's manager",
      "product_manager",
    );
    const tools = roleDocsTools(
      { productId: elsewhere.id, roleJob: "product_manager" },
      otherPm.id,
    );

    await expect(
      call(tools, "update_doc", { doc_id: roadmap.id, title: "Hijacked" }),
    ).rejects.toThrow(/product manager/i);
  });

  /* AFK-1010: auto-mode entries are retired, so an accepted write of the Ops
     policy hands its writer its stamp and no reconcile into them. */
  it("hands the ops manager the stamp and no trust task on an accepted write of its Ops policy", async () => {
    const product = await createProduct(`Policied ${++n}`);
    const ops = await createSession("product", product.id, "The ops manager", "ops_manager");
    const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
    const tools = roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id, approve);

    // A first draft is an Inbox item, accepted there (AFK-3547): the writes below are the ops manager's own, on a card.
    const made = await signedDoc(product.id, "ops_manager", "stg is disposable");
    const updated = JSON.parse(
      await call(tools, "update_doc", { doc_id: made.id, content: "stg is disposable. dev too." }),
    );
    expect(updated.next).toBeUndefined();
    expect(updated.acceptedAt).toBeTruthy();
    const edited = JSON.parse(
      await call(tools, "edit_doc", {
        doc_id: made.id,
        old_string: "dev too.",
        new_string: "dev is disposable too.",
      }),
    );
    expect(edited.next).toBeUndefined();
    expect(approve).toHaveBeenCalledTimes(2);

    const notes = JSON.parse(await call(tools, "create_doc", { title: "Notes", content: "" }));
    expect(notes.next).toBeUndefined();

    const pm = await createSession("product", product.id, "The product manager", "product_manager");
    const pmTools = roleDocsTools({ productId: product.id, roleJob: "product_manager" }, pm.id);
    const pmDoc = JSON.parse(await call(pmTools, "create_doc", { title: "Ops policy", content: "" }));
    expect(pmDoc.next).toBeUndefined();
    expect(approve).toHaveBeenCalledTimes(2);
  });

  /* AFK-1968: the ops manager's lessons are a role document of its own,
     rewritten as lessons arrive, and no part of the Ops policy: a write to it
     parks no card and hands back no trust task. */
  it("writes the ops manager's Ops lessons with no card and no trust task", async () => {
    const product = await createProduct(`Lessons ${++n}`);
    const ops = await createSession("product", product.id, "The ops manager", "ops_manager");
    const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
    const tools = roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id, approve);

    const made = JSON.parse(await call(tools, "create_doc", { title: "Ops lessons", content: "- One premise per amendment." }));
    expect(made.next).toBeUndefined();
    const rewritten = JSON.parse(
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "One premise", new_string: "Exactly one premise" }),
    );
    expect(rewritten.next).toBeUndefined();
    const whole = JSON.parse(await call(tools, "update_doc", { doc_id: made.id, content: "- Exactly one premise per amendment.\n- Name the act." }));
    expect(whole.next).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
    expect((await getDoc(made.id))!).toMatchObject({ roleJob: "ops_manager", title: "Ops lessons", acceptedAt: null });
  });

  /* AFK-992: the security lead's Security standard changes the way the Ops
     policy does, on the user's card, and owes no trust reconcile. */
  describe("a write to the Security standard", () => {
    it("parks a change on the card as the Security standard, and hands back no trust task", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const product = await createProduct(`Standard ${++n}`);
      const lead = await createSession("product", product.id, "The security lead", "security_lead");
      const tools = roleDocsTools({ productId: product.id, roleJob: "security_lead" }, lead.id, approve);
      const made = await signedDoc(product.id, "security_lead", "## Secrets");
      const edited = JSON.parse(await call(tools, "edit_doc", { doc_id: made.id, old_string: "Secrets", new_string: "Secrets held" }));
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ action: "edit", document: "Security standard" }));
      expect(edited.acceptedAt).toEqual(expect.any(String));
      expect(edited.next).toBeUndefined();
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "Secrets held", new_string: "Secrets" });

      approve.mockResolvedValue({ approved: false });
      const declined = JSON.parse(await call(tools, "edit_doc", { doc_id: made.id, old_string: "Secrets", new_string: "Keys" }));
      expect(declined.approved).toBe(false);
      expect((await getDoc(made.id))!.content).toBe("## Secrets");

      const notes = JSON.parse(await call(tools, "create_doc", { title: "Pass notes", content: "free" }));
      approve.mockClear();
      await call(tools, "edit_doc", { doc_id: notes.id, old_string: "free", new_string: "still free" });
      expect(approve).not.toHaveBeenCalled();
    });
  });

  /* AFK-1189: the Delivery lead's Balance standard is signed as the Security
     standard is. */
  describe("a write to the Balance standard", () => {
    it("parks a change on the card as the Balance standard, and writes nothing on a no", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: false }));
      const product = await createProduct(`Balance ${++n}`);
      const lead = await createSession("product", product.id, "The delivery lead", "delivery_lead");
      const tools = roleDocsTools({ productId: product.id, roleJob: "delivery_lead" }, lead.id, approve);
      const made = await signedDoc(product.id, "delivery_lead", "1. The line first.");
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "line", new_string: "board" });
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ action: "edit", document: "Balance standard" }));
      expect((await getDoc(made.id))!.content).toBe("1. The line first.");
    });
  });

  /* AFK-1743: the tech lead's Quality register is signed, and while the tech
     lead is off on its product any session on that product may write it,
     still only on the user's card. The other signed documents keep their
     owner-only rule. */
  describe("a write to the Quality register", () => {
    // A register in its shape (AFK-3674), since a first draft is held whole.
    const REGISTER = "| # | Quality | Target | Held at landing by | Read in production by | Owner |\n|---|---|---|---|---|---|\n| Q1 | Page speed | 1 s | None yet | None yet | Tech lead |\n\ntargets: Q1 1 s p95\n";
    it("files the tech lead's first draft as an Inbox item, writing nothing and raising no card", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const product = await createProduct(`Register ${++n}`);
      const lead = await createSession("product", product.id, "The tech lead", "tech_lead");
      const tools = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id, approve);
      const made = JSON.parse(await call(tools, "create_doc", { title: "Quality register", content: REGISTER }));
      expect(made).toMatchObject({ written: false, firstDraft: expect.stringMatching(/-\d+$/) });
      expect(approve).not.toHaveBeenCalled();
      expect(await signedDocFor(product.id, "tech_lead")).toBeNull();
    });

    it("lets a Do on the product draft it while the tech lead is off, as the tech lead's document, on the card", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product, todo } = await aTodo();
      const doSession = await createSession("todo", todo.id, "A Do", "do");
      const tools = await todoDocsTools(product.id, todo.id, doSession.id, approve);

      const filed = JSON.parse(await call(tools, "create_doc", { title: "Quality register", content: REGISTER }));
      expect(filed).toMatchObject({ written: false, firstDraft: expect.any(String) });
      expect(approve).not.toHaveBeenCalled();
      // Its first draft accepted in the Inbox, it is the tech lead's document.
      await settlePendingAmendment(filed.amendment, "accepted", null, null);
      const made = (await signedDocFor(product.id, "tech_lead"))!;
      const doc = (await getDoc(made.id))!;
      expect(doc).toMatchObject({ roleJob: "tech_lead", productId: product.id, content: REGISTER, creatorSessionId: doSession.id });
      expect(doc.acceptedAt).toEqual(expect.any(String));
      expect(titles(await listDocsForProduct(product.id))).not.toContain("Quality register");

      approve.mockClear();
      approve.mockResolvedValue({ approved: false });
      const declined = JSON.parse(await call(tools, "edit_doc", { doc_id: made.id, old_string: "Page speed", new_string: "Speed" }));
      expect(declined.approved).toBe(false);
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ action: "edit", document: "Quality register" }));
      expect((await getDoc(made.id))!.content).toBe(REGISTER);

      approve.mockResolvedValue({ approved: true });
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "Page speed", new_string: "Speed" });
      expect((await getDoc(made.id))!.content).toBe(REGISTER.replace("Page speed", "Speed"));

      await expect(call(tools, "create_doc", { title: "Quality register", content: "again" })).rejects.toThrow(/already/);
    });

    it("lets an exploration on the product draft it too", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const product = await createProduct(`Register exploration ${++n}`);
      const exploration = await createSession("product", product.id, "An exploration");
      const tools = explorationDocsTools({ productId: product.id }, exploration.id, approve);
      const filed = JSON.parse(await call(tools, "create_doc", { title: "Quality register", content: REGISTER, product_id: product.id }));
      expect(filed).toMatchObject({ written: false, firstDraft: expect.any(String) });
      expect((await getAmendment(filed.amendment))!).toMatchObject({ document: "tech_lead", creates: true, newString: REGISTER });
    });

    it("refuses a Do once the tech lead is on, and a Do on another product", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product, todo } = await aTodo();
      const doSession = await createSession("todo", todo.id, "A Do", "do");
      const tools = await todoDocsTools(product.id, todo.id, doSession.id, approve);
      const made = await signedDoc(product.id, "tech_lead", "rows");

      const other = await aTodo();
      const stranger = await createSession("todo", other.todo.id, "Another Do", "do");
      const strangerTools = await todoDocsTools(other.product.id, other.todo.id, stranger.id, approve);
      await expect(call(strangerTools, "edit_doc", { doc_id: made.id, old_string: "rows", new_string: "x" })).rejects.toThrow(/is the Tech lead's document/);
      await expect(call(strangerTools, "create_doc", { title: "Quality register", content: "rows", product_id: product.id })).rejects.toThrow(/is the Tech lead's document/);

      await setProductRole(product.id, "tech_lead", true);
      approve.mockClear();
      await expect(call(tools, "edit_doc", { doc_id: made.id, old_string: "rows", new_string: "x" })).rejects.toThrow(/is the Tech lead's document/);
      expect(approve).not.toHaveBeenCalled();
      expect((await getDoc(made.id))!.content).toBe("rows");
    });

    it("leaves the Security standard to its own role, whether or not that role is on", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product, todo } = await aTodo();
      const lead = await createSession("product", product.id, "The security lead", "security_lead");
      void lead;
      const standard = await signedDoc(product.id, "security_lead", "## Secrets");
      const doSession = await createSession("todo", todo.id, "A Do", "do");
      const tools = await todoDocsTools(product.id, todo.id, doSession.id, approve);
      approve.mockClear();
      await expect(call(tools, "edit_doc", { doc_id: standard.id, old_string: "Secrets", new_string: "Keys" })).rejects.toThrow(/is the Security lead's document/);
      expect(approve).not.toHaveBeenCalled();
    });
  });

  /* AFK-437, adr/0046: the Ops policy changes only when the user accepts the
     change on a card — the ops manager's own writes included. */
  describe("a write to the Ops policy", () => {
    async function opsTools(approve?: ApprovePolicy) {
      const product = await createProduct(`Policy ${++n}`);
      const ops = await createSession("product", product.id, "The ops manager", "ops_manager");
      return { product, tools: roleDocsTools({ productId: product.id, roleJob: "ops_manager" }, ops.id, approve) };
    }

    it("parks every kind of change on the card, word for word, and stamps acceptance only on a yes", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product, tools } = await opsTools(approve);

      const made = await signedDoc(product.id, "ops_manager", "stg is disposable");
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "stg", new_string: "dev" });
      expect(approve).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: "edit",
          current: { title: "Ops policy", content: "stg is disposable" },
          proposed: { title: "Ops policy", content: "dev is disposable" },
          edit: { oldString: "stg", newString: "dev", replaceAll: false },
        }),
      );

      await call(tools, "update_doc", { doc_id: made.id, folder: "ops" });
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ action: "update" }));
      await call(tools, "move_doc", { doc_id: made.id, product_id: product.id });
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ action: "move", proposed: null }));
      // Moved into the tree, it is no longer the policy, and no longer stamped.
      expect(await getDoc(made.id)).toMatchObject({ roleJob: null, acceptedAt: null });
      expect(approve).toHaveBeenCalledTimes(3);
    });

    /* AFK-2050: the date and the person whose yes let the write through, together. */
    it("records who accepted each write beside its date, and clears both once it is no longer the policy", async () => {
      const ada = { id: "person-ada", name: "Ada" };
      const bea = { id: "person-bea", name: "Bea" };
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true, by: ada }));
      const { product, tools } = await opsTools(approve);
      const made = await signedDoc(product.id, "ops_manager", "stg");
      await call(tools, "update_doc", { doc_id: made.id, content: "stg is disposable" });
      const first = await acceptanceOf(made.id);
      expect(first).toMatchObject({ by: "person-ada", name: "Ada" });

      approve.mockResolvedValue({ approved: true, by: bea });
      await call(tools, "update_doc", { doc_id: made.id, content: "stg and dev are disposable" });
      const second = await acceptanceOf(made.id);
      expect(second).toMatchObject({ by: "person-bea", name: "Bea" });
      expect(second.at).toEqual((await getDoc(made.id))!.acceptedAt);
      expect(Date.parse(second.at!)).toBeGreaterThanOrEqual(Date.parse(first.at!));

      // A yes no person gave writes nobody, rather than leaving Bea beside its date.
      approve.mockResolvedValue({ approved: true });
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "dev", new_string: "test" });
      expect(await acceptanceOf(made.id)).toMatchObject({ at: expect.any(String), by: null, name: null });

      approve.mockResolvedValue({ approved: true, by: ada });
      await call(tools, "move_doc", { doc_id: made.id, product_id: product.id });
      expect(await acceptanceOf(made.id)).toEqual({ at: null, by: null, name: null });
    });

    it("writes nothing on a no, and hands the reason back", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product, tools } = await opsTools(approve);
      const made = await signedDoc(product.id, "ops_manager", "as accepted");
      const stamped = (await getDoc(made.id))!.acceptedAt;

      approve.mockResolvedValue({ approved: false, reason: "not during service" });
      const edited = JSON.parse(
        await call(tools, "edit_doc", { doc_id: made.id, old_string: "as accepted", new_string: "widened" }),
      );
      expect(edited).toEqual({ approved: false, reason: "not during service", note: "The user declined. Nothing was written." });
      const deleted = JSON.parse(await call(tools, "delete_doc", { doc_id: made.id }));
      expect(deleted.approved).toBe(false);
      const renamed = JSON.parse(await call(tools, "update_doc", { doc_id: made.id, title: "Old policy" }));
      expect(renamed.approved).toBe(false);
      expect(await getDoc(made.id)).toMatchObject({ title: "Ops policy", content: "as accepted", acceptedAt: stamped });

      // A create once one is accepted writes nothing: a first draft never writes over a signed document.
      await expect(call(tools, "create_doc", { title: "Ops policy", content: "second" })).rejects.toThrow(/accepted already/);
    });

    it("parks a rename onto the title, and leaves the ops manager's other documents alone", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { tools } = await opsTools(approve);
      const notes = JSON.parse(await call(tools, "create_doc", { title: "Notes", content: "draft rules" }));
      await call(tools, "edit_doc", { doc_id: notes.id, old_string: "draft", new_string: "proposed" });
      expect(approve).not.toHaveBeenCalled();

      const promoted = JSON.parse(await call(tools, "update_doc", { doc_id: notes.id, title: "Ops policy" }));
      expect(approve).toHaveBeenCalledWith(
        expect.objectContaining({ action: "update", proposed: { title: "Ops policy", content: "proposed rules" } }),
      );
      expect(promoted.acceptedAt).toEqual(expect.any(String));
    });

    it("files no first draft from a surface built without the policy's card", async () => {
      const { tools } = await opsTools();
      await expect(call(tools, "create_doc", { title: "Ops policy", content: "x" })).rejects.toThrow(
        /only by a person's Accept in the Inbox/,
      );
    });

    it("writes nothing when the policy moved while the card was waiting", async () => {
      let release: (v: { approved: boolean }) => void = () => {};
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product, tools } = await opsTools(approve);
      const made = await signedDoc(product.id, "ops_manager", "one");

      approve.mockImplementationOnce(() => new Promise((r) => (release = r)));
      const pending = call(tools, "edit_doc", { doc_id: made.id, old_string: "one", new_string: "two" });
      await new Promise((r) => setTimeout(r, 5));
      approve.mockResolvedValue({ approved: true });
      await call(tools, "edit_doc", { doc_id: made.id, old_string: "one", new_string: "three" });
      release({ approved: true });
      await expect(pending).rejects.toThrow(/changed while the card was open/);
      expect((await getDoc(made.id))!.content).toBe("three");
    });

    /* A client product's session was refused with nowhere to go. */
    it("tells a session refused the policy to ask the ops manager", async () => {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const { product } = await opsTools(approve);
      const made = await signedDoc(product.id, "ops_manager", "x");
      const { todo } = await aTodo();
      const outsider = await todoDocsTools(product.id, todo.id);
      await expect(
        call(outsider, "edit_doc", { doc_id: made.id, old_string: "x", new_string: "y" }),
      ).rejects.toThrow(/ask the ops manager — an ask_questions question of kind ops, or a loose end/);
    });
  });

  /* AFK-3547: a signed document's first draft is an Inbox item, never a card,
     whoever is in the conversation, and nothing is written until a person's
     Accept there. */
  describe("a signed document's first draft", () => {
    async function lead() {
      const approve = vi.fn<ApprovePolicy>(async () => ({ approved: true }));
      const product = await createProduct(`First draft ${++n}`);
      const session = await createSession("product", product.id, "The security lead", "security_lead");
      const tools = roleDocsTools({ productId: product.id, roleJob: "security_lead" }, session.id, approve);
      return { approve, product, session, tools };
    }

    it("files it on a trust todo of its own, with its headline and why, and writes nothing", async () => {
      const { approve, product, session, tools } = await lead();
      const filed = JSON.parse(
        await call(tools, "create_doc", { title: "Security standard", content: "## Secrets", headline: "Secrets kept out of transcripts", why: "Read the vault's setup." }),
      );
      expect(filed).toMatchObject({ written: false, firstDraft: expect.any(String), amendment: expect.any(String) });
      expect(filed.note).toMatch(/Security standard, first draft/);
      expect(approve).not.toHaveBeenCalled();
      expect(await signedDocFor(product.id, "security_lead")).toBeNull();
      const trust = (await getTodo(filed.firstDraft))!;
      expect(trust).toMatchObject({ hold: "trust", title: "Secrets kept out of transcripts", body: "Read the vault's setup.", state: "open" });
      expect(await pendingAmendmentFor(trust.id)).toMatchObject({ id: filed.amendment, creates: true, oldString: "", newString: "## Secrets", document: "security_lead", sessionId: session.id });
    });

    it("leaves one item where a second create comes while it waits, saying so as a result, not an error", async () => {
      const { tools } = await lead();
      const first = JSON.parse(await call(tools, "create_doc", { title: "Security standard", content: "one" }));
      const again = JSON.parse(await call(tools, "create_doc", { title: "Security standard", content: "two" }));
      expect(again).toMatchObject({ written: false, waiting: first.firstDraft });
      expect(again.note).toMatch(/draft_amendment/);
      expect((await getAmendment(first.amendment))!.outcome).toBeNull();
    });

    it("files one item where two creates of the same document overlap", async () => {
      const { product, tools } = await lead();
      const [a, b] = (await Promise.all([
        call(tools, "create_doc", { title: "Security standard", content: "one" }),
        call(tools, "create_doc", { title: "Security standard", content: "two" }),
      ])).map((r) => JSON.parse(r));
      const filed = [a, b].filter((r) => r.firstDraft);
      expect(filed).toHaveLength(1);
      expect([a, b].find((r) => !r.firstDraft)).toMatchObject({ written: false, waiting: filed[0].firstDraft });
      const trusts = (await listOpenHolds(product.id)).filter((h) => h.hold === "trust");
      expect(trusts.map((h) => h.ref)).toEqual([filed[0].firstDraft]);
      expect((await listPendingAmendments(product.id)).map((x) => x.id)).toEqual([filed[0].amendment]);
    });

    it("titles its trust todo by the product's document where no headline is given", async () => {
      const { product, tools } = await lead();
      const filed = JSON.parse(await call(tools, "create_doc", { title: "Security standard", content: "x" }));
      expect((await getTodo(filed.firstDraft))!.title).toBe(`${product.name}'s Security standard`);
    });

    it("is written and stamped accepted, with who accepted it, only by its Accept", async () => {
      const { product, session, tools } = await lead();
      const filed = JSON.parse(await call(tools, "create_doc", { title: "Security standard", content: "## Secrets" }));
      const settled = await settlePendingAmendment(filed.amendment, "accepted", null, { id: "person-ada", name: "Ada" });
      expect(settled).toMatchObject({ outcome: "accepted", answeredBy: { id: "person-ada", name: "Ada" } });
      const meta = (await signedDocFor(product.id, "security_lead"))!;
      const doc = (await getDoc(meta.id))!;
      expect(doc).toMatchObject({ title: "Security standard", roleJob: "security_lead", content: "## Secrets", creatorSessionId: session.id });
      expect(doc.acceptedAt).toEqual(expect.any(String));
      expect(await acceptanceOf(meta.id)).toMatchObject({ by: "person-ada", name: "Ada" });
    });

    it("refuses an Accept where the document was accepted meanwhile, writing nothing", async () => {
      const { product, tools } = await lead();
      const filed = JSON.parse(await call(tools, "create_doc", { title: "Security standard", content: "stale" }));
      const meanwhile = await signedDoc(product.id, "security_lead", "accepted meanwhile");
      const settled = await settlePendingAmendment(filed.amendment, "accepted", null, { id: "person-ada", name: "Ada" });
      expect(settled).toMatchObject({ outcome: "refused", note: expect.stringMatching(/accepted since/) });
      expect((await getDoc(meanwhile.id))!.content).toBe("accepted meanwhile");
    });

    it("writes nothing on a decline", async () => {
      const { product, tools } = await lead();
      const filed = JSON.parse(await call(tools, "create_doc", { title: "Security standard", content: "x" }));
      await settlePendingAmendment(filed.amendment, "rejected", "not yet", null);
      expect(await signedDocFor(product.id, "security_lead")).toBeNull();
    });
  });

  it("still reads a role's document from any session, by id and by search", async () => {
    const product = await createProduct(`Readable ${++n}`);
    await createDoc(
      { productId: product.id, roleJob: "product_manager" },
      "Roadmap",
      "the nearest priority is table service",
    );
    const { todo } = await aTodo();
    const outsider = await todoDocsTools(product.id, todo.id);

    const hits = JSON.parse(
      await tool(outsider, "search_docs").run({
        query: "table service",
        product_id: product.id,
      } as never),
    );
    expect(titles(hits)).toContain("Roadmap");
  });
});

/* AFK-1464: AFK-1007 and AFK-1210 both titled an ADR 0090, because the
   number was chosen at drafting and never checked at the write. */
describe("an ADR's number", () => {
  const adr = (tools: HarnessTool[], title: string, extra: Record<string, unknown> = {}) =>
    tool(tools, "create_doc").run({ title, folder: "adr", content: "", ...extra } as never);

  it("is refused where another ADR in the tree holds it, naming the next free one", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    await adr(tools, "0001 First");
    await adr(tools, "0002 Second");

    await expect(adr(tools, "0001 Again")).rejects.toThrow(
      /ADR 0001 is already "0001 First".*next free number is 0003/,
    );
  });

  it("is free outside the adr folder, and in another tree", async () => {
    const { product, todo } = await aTodo();
    const other = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    await adr(tools, "0001 First");

    await tool(tools, "create_doc").run({ title: "0001 Not an ADR", content: "" } as never);
    await adr(tools, "0001 Theirs", { product_id: other.product.id });
  });

  it("is checked when a rename or a move claims it, but not against the document itself", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    await adr(tools, "0001 First");
    const second = JSON.parse(await adr(tools, "0002 Second"));
    const loose = await createDoc({ productId: product.id }, "0001 Loose", "");

    await tool(tools, "update_doc").run({ doc_id: second.id, title: "0002 Second, retitled" } as never);
    await expect(
      tool(tools, "update_doc").run({ doc_id: second.id, title: "0001 Second" } as never),
    ).rejects.toThrow("ADR 0001 is already");
    await expect(
      tool(tools, "update_doc").run({ doc_id: loose.id, folder: "adr" } as never),
    ).rejects.toThrow("ADR 0001 is already");
    await expect(
      tool(tools, "move_doc").run({ doc_id: loose.id, product_id: product.id, folder: "adr" } as never),
    ).rejects.toThrow("ADR 0001 is already");
  });
});

/* AFK-1602: a canonical document grown past one read_doc is read in slices or
   not at all, so every write that leaves one past the line says so, and how to
   split it. A pass's own documents never warn. */
describe("a write that leaves a canonical document too large to read whole", () => {
  const big = `${"x".repeat(DOC_SPLIT_AT - 3)}end`;

  it("warns on create, update and edit in a product's tree, with how to split it", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);

    const made = JSON.parse(await tool(tools, "create_doc").run({ title: "Lifecycle", content: big } as never));
    expect(made.warning).toBeUndefined();
    const edited = JSON.parse(
      await tool(tools, "edit_doc").run({ doc_id: made.id, old_string: "end", new_string: "ends" } as never),
    );
    expect(edited.warning).toMatch(/50,001 characters/);
    expect(edited.warning).toMatch(/Split it along its top-level headings/);
    expect(edited.warning).toMatch(/Keep this document, with the same id and folder, as the index/);
    const updated = JSON.parse(
      await tool(tools, "update_doc").run({ doc_id: made.id, title: "Session lifecycle" } as never),
    );
    expect(updated.warning).toMatch(/Split it/);
    const created = JSON.parse(
      await tool(tools, "create_doc").run({ title: "Entity model", content: `${big}!` } as never),
    );
    expect(created.warning).toMatch(/Split it/);
    const trimmed = JSON.parse(
      await tool(tools, "update_doc").run({ doc_id: created.id, content: "short" } as never),
    );
    expect(trimmed.warning).toBeUndefined();
  });

  it("says nothing for a todo's attachment", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    const made = await create(tools, { title: "Closing record", content: `${big}!`, todo_id: todo.id });
    expect(made).not.toHaveProperty("warning");
  });

  it("tells a role to trim its document rather than split it", async () => {
    const product = await createProduct(`Sized ${++n}`);
    const pm = await createSession("product", product.id, "The product manager", "product_manager");
    const tools = roleDocsTools({ productId: product.id, roleJob: "product_manager" }, pm.id);
    const made = JSON.parse(await tool(tools, "create_doc").run({ title: "Roadmap", content: `${big}!` } as never));
    expect(made.warning).toMatch(/trim it rather than splitting it/);
  });
});

/* AFK-3345: a policy is never warned by its size, whoever owns it. It is
   warned where a section read by part no longer returns in one read_doc, or a
   policy with no shape doesn't, and where a repo prefix names no repo. */
describe("a write to a policy", () => {
  const part = (heading: string, globs: string, body: string) => [`## ${heading}`, `Applies to: ${globs}`, "", body].join("\n");

  it("warns a part past one read to split by what triggers it, naming no number", async () => {
    const product = await createProduct(`Shaped ${++n}`);
    const lead = await createSession("product", product.id, "The tech lead", "tech_lead");
    const tools = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id);
    const content = ["## Core", "Every change.", part("Migrations", "`migrations/**`", "x".repeat(DOC_SPLIT_AT)), part("Pages", "`src/app/**`", "short")].join("\n\n");
    const made = JSON.parse(await tool(tools, "create_doc").run({ title: "Verification standard", content } as never));
    expect(made.warning).toMatch(/"Migrations" no longer returns in one read_doc/);
    expect(made.warning).toMatch(/Split it by what triggers it/);
    expect(made.warning).not.toMatch(/\d/);
    expect(made.warning).not.toMatch(/trim it/);
  });

  it("says nothing of a shaped policy whose every section reads whole, however long the whole", async () => {
    const product = await createProduct(`Shaped ${++n}`);
    const lead = await createSession("product", product.id, "The tech lead", "tech_lead");
    const tools = roleDocsTools({ productId: product.id, roleJob: "tech_lead" }, lead.id);
    const half = "y".repeat(DOC_SPLIT_AT / 2 + 10);
    const content = ["## Core", half, part("A", "`a/**`", half), part("B", "`b/**`", half)].join("\n\n");
    const made = JSON.parse(await tool(tools, "create_doc").run({ title: "Verification standard", content } as never));
    expect(made).not.toHaveProperty("warning");
  });

  it("gives a tree document titled as a policy the policy's warning, not the split one", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    const made = JSON.parse(await tool(tools, "create_doc").run({ title: "UX standard", content: `## Principles\n${"x".repeat(DOC_SPLIT_AT)}` } as never));
    expect(made.warning).toMatch(/Give it parts by what triggers them/);
    expect(made.warning).not.toMatch(/Split it along its top-level headings/);
    expect(made.warning).not.toMatch(/\d/);
  });

  it("names a repo prefix that names no repo of the product", async () => {
    const { product, todo } = await aTodo();
    const tools = await todoDocsTools(product.id, todo.id);
    const content = ["## Core", "Every change.", part("Infra", "`nosuchrepo:terraform/**`, `deploy/**`", "Plan it.")].join("\n\n");
    const made = JSON.parse(await tool(tools, "create_doc").run({ title: "UX standard", content } as never));
    expect(made.warning).toMatch(/`nosuchrepo:terraform\/\*\*` names no repo of this product/);
  });
});

/* AFK-1742: a policy too long to read whole is read by section, a heading
   and what sits under it, so a session never slices a spilled file. */
describe("read_doc by section", () => {
  it("returns one section of a role's standard, and names the headings where none matches", async () => {
    const { product, todo } = await aTodo();
    const standard = await createDoc(
      { productId: product.id, roleJob: "tech_lead" },
      "Verification standard",
      "# Verification standard\n## Migrations\nReversible.\n## Tills\nOffline.\n## Migrations\nAgain.",
    );
    const tools = await todoDocsTools(product.id, todo.id);
    const read = JSON.parse(await tool(tools, "read_doc").run({ doc_id: standard.id, section: "migrations" } as never));
    expect(read.content).toBe("## Migrations\nReversible.");
    expect(read.section).toBe("Migrations");
    expect(read.note).toMatch(/1 more heading read "Migrations"; this is the first/);
    expect(read.id).toBe(standard.id);
    await expect(
      tool(tools, "read_doc").run({ doc_id: standard.id, section: "Payments" } as never),
    ).rejects.toThrow('has no heading "Payments". The headings: Verification standard · Migrations · Tills · Migrations');
  });

  // AFK-3319: sessions ask by a rule's number or a heading's opening words.
  it("finds a heading by its number or opening words, and names the candidates where several fit", async () => {
    const { product, todo } = await aTodo();
    const standard = await createDoc(
      { productId: product.id },
      "Verification standard",
      "# Verification standard\n## 1. What proves a change\n### 1.2 The Do's proof\nWhat you ran.\n## The connection (`db.ts`)\nOne pool.\n## The checks\nGating.",
    );
    const tools = await todoDocsTools(product.id, todo.id);
    const read = JSON.parse(await tool(tools, "read_doc").run({ doc_id: standard.id, section: "1.2" } as never));
    expect(read.section).toBe("1.2 The Do's proof");
    expect(read.content).toBe("### 1.2 The Do's proof\nWhat you ran.");
    const opening = JSON.parse(await tool(tools, "read_doc").run({ doc_id: standard.id, section: "The connection" } as never));
    expect(opening.content).toBe("## The connection (`db.ts`)\nOne pool.");
    await expect(tool(tools, "read_doc").run({ doc_id: standard.id, section: "The" } as never)).rejects.toThrow(
      '"Verification standard" has 2 headings "The" could match: The connection (`db.ts`) · The checks. Ask for one with more of the heading words.',
    );
  });
});

/* AFK-13515: the briefing lists a policy's parts by heading alone, so a
   session asks which parts its paths meet, and is told what a change Verify
   on them would be quoted. */
describe("read_doc with paths", () => {
  const standard = [
    "Applies to: `src/**`, `afk-deploy:**/*.tf`",
    "# Verification standard",
    "## Proof every change carries",
    "What you ran.",
    "## The store",
    "Applies to: `src/lib/store/**`",
    "Reversible.",
    "## Pages",
    "Applies to: `src/app/**`",
    "## Charts and infrastructure",
    "Applies to: `afk-deploy:**/*.tf`, `afk:deploy/**`",
  ].join("\n");

  /** A product with repos `afk` and `afk-deploy` (or those named), its standard, and a todo's tools. */
  async function aStandard(repos = ["afk", "afk-deploy"]) {
    const { product, todo } = await aTodo();
    const { createProductRepo } = await import("@/lib/store/bound/products");
    for (const r of repos) await createProductRepo(product.id, r);
    const doc = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", standard);
    const read = async (args: Record<string, unknown>) => JSON.parse(await tool(await todoDocsTools(product.id, todo.id), "read_doc").run({ doc_id: doc.id, ...args } as never));
    return { product, todo, doc, read };
  }

  it("names the core and the one part a path meets, in place of the text", async () => {
    const { doc, read } = await aStandard();
    const met = await read({ paths: ["src/lib/store/todos.ts"], repo: "afk" });
    expect(met).toEqual({
      id: doc.id,
      title: "Verification standard",
      repo: "afk",
      applies: true,
      core: ["Proof every change carries"],
      parts: ["The store"],
      otherParts: ["Pages", "Charts and infrastructure"],
      note: "A change touching these paths in afk meets this policy's core and the parts in `parts`: what a change Verify on it is quoted. Read any of them with `read_doc`, its heading as `section`.",
    });
  });

  it("names no part for a path the policy reaches that meets none", async () => {
    const { read } = await aStandard();
    const met = await read({ paths: ["src/lib/clock.ts"], repo: "afk" });
    expect(met).toMatchObject({ applies: true, parts: [], otherParts: ["The store", "Pages", "Charts and infrastructure"] });
    expect(met.note).toContain("meets this policy's core and no part");
  });

  it("says the policy doesn't apply to paths outside its scope", async () => {
    const { read } = await aStandard();
    const met = await read({ paths: ["README.md"], repo: "afk" });
    expect(met).toMatchObject({ applies: false, core: ["Proof every change carries"], parts: [] });
    expect(met.note).toBe("This policy doesn't apply to these paths in afk: none is a path its opening `Applies to:` line names, so neither its core nor any part holds for a change touching only them.");
  });

  it("reads a glob prefixed with a repo in that repo alone", async () => {
    const { read } = await aStandard();
    expect(await read({ paths: ["terraform/main.tf"], repo: "afk-deploy" })).toMatchObject({ applies: true, parts: ["Charts and infrastructure"] });
    expect(await read({ paths: ["terraform/main.tf"], repo: "afk" })).toMatchObject({ applies: false, parts: [] });
    expect(await read({ paths: ["deploy/hub/values.yaml", "src/app/page.tsx"], repo: "afk" })).toMatchObject({ applies: true, parts: ["Pages", "Charts and infrastructure"] });
  });

  it("takes the product's only repo where none is named", async () => {
    const { read } = await aStandard(["app"]);
    expect(await read({ paths: ["src/app/page.tsx"] })).toMatchObject({ repo: "app", parts: ["Pages"] });
  });

  it("refuses a repo the product doesn't have, and a repo left out where it has several", async () => {
    const { read, product } = await aStandard();
    await expect(read({ paths: ["src/a.ts"], repo: "nosuchrepo" })).rejects.toThrow(
      `\`nosuchrepo\` isn't one of ${product.name}'s repos, which are \`afk\`, \`afk-deploy\`: name one of them as \`repo\`. Nothing was matched.`,
    );
    await expect(read({ paths: ["src/a.ts"] })).rejects.toThrow(`${product.name} has more than one repo (\`afk\`, \`afk-deploy\`): name the one these paths are in as \`repo\`. Nothing was matched.`);
  });

  it("refuses a product with no repo", async () => {
    const { read, product } = await aStandard([]);
    await expect(read({ paths: ["src/a.ts"] })).rejects.toThrow(`${product.name} has no repo for \`paths\` to be read in. Nothing was matched.`);
  });

  it("refuses beside section or version, and repo without paths", async () => {
    const { read } = await aStandard();
    const words = "`paths` names the parts of a policy as it stands, so it takes no `section` or `version`: ask with `paths` alone, then read each part it names by `section`. Nothing was read.";
    await expect(read({ paths: ["src/a.ts"], repo: "afk", section: "Pages" })).rejects.toThrow(words);
    await expect(read({ paths: ["src/a.ts"], repo: "afk", version: 1 })).rejects.toThrow(words);
    await expect(read({ repo: "afk" })).rejects.toThrow("`repo` says which repo `paths` are in: give `paths` with it. Nothing was read.");
  });

  it("refuses a document that isn't a policy, and says why", async () => {
    const { product, todo } = await aTodo();
    const notes = await createDoc({ productId: product.id }, "Notes", "Applies to: `src/**`\n## A");
    const tools = await todoDocsTools(product.id, todo.id);
    await expect(tool(tools, "read_doc").run({ doc_id: notes.id, paths: ["src/a.ts"] } as never)).rejects.toThrow(
      '"Notes" isn\'t one of a product\'s policies, so `paths` has no parts to name: it answers on a policy the briefing\'s Policies block lists by its core and parts. Read this document without `paths`. Nothing was matched.',
    );
    // A todo's attachment titled as a policy isn't the product's.
    const attached = await createDoc({ todoId: todo.id }, "Verification standard", standard);
    await expect(tool(tools, "read_doc").run({ doc_id: attached.id, paths: ["src/a.ts"] } as never)).rejects.toThrow("isn't one of a product's policies");
  });

  it("refuses a second copy of a policy's title, naming the one the briefing lists", async () => {
    const { product, todo, doc } = await aStandard();
    const copy = await createDoc({ productId: product.id }, "Verification standard", standard);
    const tools = await todoDocsTools(product.id, todo.id);
    await expect(tool(tools, "read_doc").run({ doc_id: copy.id, paths: ["src/a.ts"], repo: "afk" } as never)).rejects.toThrow(
      `This "Verification standard" isn't the product's policy of that title: the briefing lists ${doc.id}, the one a change Verify is quoted from. Ask \`read_doc\` with \`paths\` on that id. Nothing was matched.`,
    );
  });

  it("answers on the policy it is asked on, beside the product's others", async () => {
    const { product, doc, read } = await aStandard();
    await createDoc({ productId: product.id, roleJob: "security_lead" }, "Security standard", "## Secrets\nNone in a log.");
    expect(await read({ paths: ["src/app/page.tsx"], repo: "afk" })).toMatchObject({ id: doc.id, parts: ["Pages"] });
  });

  it("refuses a policy with no shape, which applies whole", async () => {
    const { product, todo } = await aTodo();
    const { createProductRepo } = await import("@/lib/store/bound/products");
    await createProductRepo(product.id, "app");
    const ux = await createDoc({ productId: product.id }, "UX standard", "## Principles\nPlain words.");
    await expect(tool(await todoDocsTools(product.id, todo.id), "read_doc").run({ doc_id: ux.id, paths: ["src/a.ts"] } as never)).rejects.toThrow(
      "The UX standard isn't read by part: it has no `Applies to:` line, so no part for `paths` to name, and all of it applies to every change. Read it whole, or by `section`. Nothing was matched.",
    );
  });
});

describe("another client's names in a published document (AFK-1728)", () => {
  /** A product with a public repo, its todo, and another client whose product's name it must not publish. */
  async function published() {
    const { product, todo } = await aTodo();
    const { createProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
    await createProductRepo(product.id, "app");
    await updateProductRepo(product.id, "app", { public: true });
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await createClient(`Globex ${tag}`);
    await createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    return { product, todo, tag, globex, tools: await todoDocsTools(product.id, todo.id) };
  }
  const run = (tools: HarnessTool[], name: string, args: object) => Promise.resolve().then(() => tool(tools, name).run(args as never));

  it("refuses a document that would name one, saying where and what kind, never the name", async () => {
    const w = await published();
    const refused = run(w.tools, "create_doc", { title: "0001 A decision", folder: "adr", content: `Intro.\nAs hydra-portal-${w.tag}'s deck showed.` });
    await expect(refused).rejects.toThrow(/nothing was written: .*'s documents travel in app's docs\/store\/, and this would add another client's name at line 2: another client's product name or slug\. .*client's own tree/);
    await expect(refused).rejects.not.toThrow(w.tag);
    expect(titles(await listDocsForProduct(w.product.id))).not.toContain("0001 A decision");
    await expect(run(w.tools, "create_doc", { title: `Hydra Portal ${w.tag} notes`, content: "" })).rejects.toThrow(/at its title: another client's product name/);
  });

  it("refuses an edit or an update that adds one, and lets one through that removes one of two", async () => {
    const w = await published();
    const doc = await createDoc({ productId: w.product.id }, "Cells", `One.\nhydra-portal-${w.tag} here.\nAnd hydra-portal-${w.tag} there.`);
    await expect(run(w.tools, "edit_doc", { doc_id: doc.id, old_string: "One.", new_string: `Globex ${w.tag}.` })).rejects.toThrow(/line 1: another client's name/);
    await expect(run(w.tools, "update_doc", { doc_id: doc.id, content: `Globex ${w.tag}.` })).rejects.toThrow(/line 1: another client's name/);
    await run(w.tools, "edit_doc", { doc_id: doc.id, old_string: `hydra-portal-${w.tag} here.`, new_string: "a cell here." });
    expect((await getDoc(doc.id))!.content).toContain("a cell here.");
  });

  it("refuses a move that would bring one into the published tree, and none out of it", async () => {
    const w = await published();
    const onTodo = await createDoc({ todoId: w.todo.id }, "The design", `For Globex ${w.tag}.`);
    await expect(run(w.tools, "move_doc", { doc_id: onTodo.id, product_id: w.product.id })).rejects.toThrow(/line 1: another client's name/);
    expect((await getDoc(onTodo.id))!.todoId).toBe(w.todo.id);
  });

  it("leaves alone what the export doesn't publish: a todo's attachment, a client's tree, a product with no public repo", async () => {
    const w = await published();
    await run(w.tools, "create_doc", { title: "Notes", content: `For Globex ${w.tag}.`, todo_id: w.todo.ref });
    await run(w.tools, "create_doc", { title: "Notes", content: `For Globex ${w.tag}.`, client_id: w.globex.id });
    const { product, todo } = await aTodo();
    await run(await todoDocsTools(product.id, todo.id), "create_doc", { title: "Notes", content: `For Globex ${w.tag}.` });
    expect(titles(await listDocsForProduct(product.id))).toContain("Notes");
  });
});

describe("identifiers from a private repo in a published document (AFK-6326)", () => {
  // Made up for the test: a host, an address and a GUID only the private repo holds.
  const HOST = "zot.cell-7.example.net";
  const IP = "10.71.4.9";
  const GUID = "4b1f0c2e-9d3a-4e7b-8c21-5f6a7b8c9d0e";
  const DEPLOY = { "cell/deploy.env": `REGISTRY=${HOST}\nDOOR_IP=${IP}\nTENANT=${GUID}\n` };

  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=session", ...args], { cwd, encoding: "utf8" });
  function commit(dir: string, files: Record<string, string>) {
    if (!existsSync(path.join(dir, ".git"))) {
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
    }
    for (const [f, t] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), t);
      git(dir, "add", f);
    }
    git(dir, "commit", "-qm", "change");
  }

  /** A product whose public repo `app` publishes its documents, and whose private repo `deploy` holds the identifiers. */
  async function published(app: Record<string, string> = { "README.md": "app\n" }) {
    const { product, todo } = await aTodo();
    const { createProductRepo, updateProductRepo, getProduct } = await import("@/lib/store/bound/products");
    await createProductRepo(product.id, "app");
    await updateProductRepo(product.id, "app", { public: true });
    await createProductRepo(product.id, "deploy");
    const repos = (await getProduct(product.id))!.repos;
    const dirs = { app: repos.find((r) => r.name === "app")!.localPath, deploy: repos.find((r) => r.name === "deploy")!.localPath };
    // The test home outlives a run, and product names repeat across runs.
    const { bareRepoPath } = await import("@/lib/git-remote");
    for (const name of ["app", "deploy"] as const) for (const dir of [dirs[name], bareRepoPath(product.slug, name)]) rmSync(dir, { recursive: true, force: true });
    commit(dirs.app, app);
    commit(dirs.deploy, DEPLOY);
    return { product, todo, dirs, tools: await todoDocsTools(product.id, todo.id) };
  }
  const run = (tools: HarnessTool[], name: string, args: object) => Promise.resolve().then(() => tool(tools, name).run(args as never));
  /** A private repo's copy of an exported document, as the lander's export writes one. */
  const copy = (id: string, title: string, body: string) =>
    `<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "${title}" (${id}); change it there. -->\n\n${body}\n`;

  it("refuses a hostname, an IP address and a GUID, saying where and what kind, never the value", async () => {
    const w = await published();
    for (const [value, kind] of [[HOST, "a hostname"], [IP, "an IP address"], [GUID, "a GUID"]]) {
      const refused = run(w.tools, "create_doc", { title: "The cell", content: `Intro.\nIt runs at ${value} today.` });
      await expect(refused).rejects.toThrow(
        new RegExp(`nothing was written: .*'s documents travel in app's docs/store/, and this would add an identifier from this product's private repos at line 2: ${kind} from deploy\\. .*\\.afk/published`),
      );
      await expect(refused).rejects.not.toThrow(value);
    }
    expect(titles(await listDocsForProduct(w.product.id))).not.toContain("The cell");
    await expect(run(w.tools, "create_doc", { title: `Notes on ${HOST}`, content: "" })).rejects.toThrow(/at its title: a hostname from deploy/);
  });

  it("lets a host through once main's .afk/published lists it", async () => {
    const w = await published({ ".afk/published": `# a third party's\n${HOST}\n` });
    await run(w.tools, "create_doc", { title: "The registry", content: `Pulled from ${HOST}.` });
    await expect(run(w.tools, "create_doc", { title: "The door", content: `Behind ${IP}.` })).rejects.toThrow(/line 1: an IP address from deploy/);
  });

  it("judges only what the export adds: an unchanged line passes, a moved one is refused", async () => {
    const w = await published();
    // Written before the check, as the store holds such lines today.
    const doc = await createDoc({ productId: w.product.id }, "Cells", `One.\nThe door is ${IP}.\nTwo.\nThree.`);
    await run(w.tools, "edit_doc", { doc_id: doc.id, old_string: "Two.", new_string: "Two, reworded." });
    expect((await getDoc(doc.id))!.content).toContain("Two, reworded.");
    await expect(run(w.tools, "update_doc", { doc_id: doc.id, content: `One.\nTwo, reworded.\nThree.\nThe door is ${IP}.` })).rejects.toThrow(/at line 4: an IP address from deploy/);
    await expect(run(w.tools, "update_doc", { doc_id: doc.id, folder: "cells" })).rejects.toThrow(/at line 2: an IP address from deploy/);
    await expect(run(w.tools, "edit_doc", { doc_id: doc.id, old_string: `The door is ${IP}.`, new_string: `The door is ${IP}, still.` })).rejects.toThrow(/line 2: an IP address/);
    // The same file name, but the title is written into the export's header and index.
    const door = await createDoc({ productId: w.product.id }, `Door ${IP.replaceAll(".", " ")}`, "One.");
    await expect(run(w.tools, "update_doc", { doc_id: door.id, title: `Door ${IP}` })).rejects.toThrow(/at its title: an IP address from deploy/);
  });

  it("reads the private files once per main commit, and the published list once per blob", async () => {
    const { docWriteReads } = await import("@/lib/public-guard");
    const w = await published({ ".afk/published": "registry.example.org\n" });
    const before = { ...docWriteReads };
    await run(w.tools, "create_doc", { title: "First", content: "Nothing private." });
    await run(w.tools, "create_doc", { title: "Second", content: "Nothing private either." });
    expect(docWriteReads.files - before.files).toBe(1);
    expect(docWriteReads.published - before.published).toBe(1);
    commit(w.dirs.deploy, { "cell/more.env": "OTHER=10.71.4.10\n" });
    await expect(run(w.tools, "create_doc", { title: "Third", content: "At 10.71.4.10." })).rejects.toThrow(/an IP address from deploy/);
    expect(docWriteReads.files - before.files).toBe(2);
    expect(docWriteReads.published - before.published).toBe(1);
  });

  it("reads an exported document again only once it is written, to discount its private copy (AFK-12557)", async () => {
    const { docWriteReads } = await import("@/lib/public-guard");
    // Only the private copies hold this address, so whether a write may add it rests on the discount alone.
    const COPIED = "10.71.4.20";
    const w = await published();
    const cells = await createDoc({ productId: w.product.id }, "Cells", `The door is ${COPIED}.`);
    const hosts = await createDoc({ productId: w.product.id }, "Hosts", "The registry.");
    commit(w.dirs.deploy, { "docs/store/cells.md": copy(cells.id, "Cells", `The door is ${COPIED}.`), "docs/store/hosts.md": copy(hosts.id, "Hosts", "The registry.") });
    const before = docWriteReads.exported;
    await run(w.tools, "create_doc", { title: "First", content: `Behind ${COPIED}.` });
    expect(docWriteReads.exported - before).toBe(2);
    const second = await countStatements(() => run(w.tools, "create_doc", { title: "Second", content: `Still behind ${COPIED}.` }));
    expect(docWriteReads.exported - before).toBe(2);
    // Ten more copies cost the first write after them ten reads, and the write after that none.
    const more = await Promise.all(Array.from({ length: 10 }, (_, i) => createDoc({ productId: w.product.id }, `More ${i}`, "Words.")));
    commit(w.dirs.deploy, Object.fromEntries(more.map((d, i) => [`docs/store/more-${i}.md`, copy(d.id, `More ${i}`, "Words.")])));
    await run(w.tools, "create_doc", { title: "Warm", content: "Words." });
    expect(docWriteReads.exported - before).toBe(12);
    const after = await countStatements(() => run(w.tools, "create_doc", { title: "Fourth", content: `Behind ${COPIED} again.` }));
    expect(after.count).toBe(second.count);
    expect(docWriteReads.exported - before).toBe(12);
    // Written, the document no longer carries the address, so its copy is a step behind, and the write reads
    // every other exported document once, the fifteen the export carries, for what they publish (AFK-9405).
    await run(w.tools, "edit_doc", { doc_id: cells.id, old_string: `The door is ${COPIED}.`, new_string: "The door." });
    expect(docWriteReads.exported - before).toBe(27);
    // First, Second and Fourth publish the address, so it still passes; only the document written is read
    // again, for its copy and among every exported one, and the write after that only Third, written since.
    await run(w.tools, "create_doc", { title: "Third", content: `Behind ${COPIED}.` });
    expect(docWriteReads.exported - before).toBe(29);
    await run(w.tools, "create_doc", { title: "Fifth", content: `Behind ${COPIED} at last.` });
    expect(docWriteReads.exported - before).toBe(30);
  });

  it("lands a line moved between exported documents while the private copy holds the old split (AFK-9405)", async () => {
    const { publicGuard, identifierIn, privateChangeMeets } = await import("@/lib/public-guard");
    const { readChange } = await import("@/lib/landing-change");
    const { getProduct } = await import("@/lib/store/bound/products");
    // Only the private copy holds this address, as the store's document did before the move.
    const MOVED = "10.71.4.30";
    const w = await published();
    const cases = await createDoc({ productId: w.product.id }, "Cases", `Cases.\nThe bot is at ${MOVED}.`);
    await run(w.tools, "create_doc", { title: "Ops cases", content: `The bot is at ${MOVED}.` });
    await run(w.tools, "edit_doc", { doc_id: cases.id, old_string: `\nThe bot is at ${MOVED}.`, new_string: "" });
    const ops = (await listDocsForProduct(w.product.id)).find((d) => d.title === "Ops cases")!;
    commit(w.dirs.app, { "docs/store/ops-cases.md": copy(ops.id, "Ops cases", `The bot is at ${MOVED}.`) });
    // deploy's export lands the old split after app's landed the new one.
    const base = git(w.dirs.deploy, "rev-parse", "HEAD").trim();
    commit(w.dirs.deploy, { "docs/store/cases.md": copy(cases.id, "Cases", `Cases.\nThe bot is at ${MOVED}.`) });
    const product = (await getProduct(w.product.id))!;
    const repo = (name: string) => product.repos.find((r) => r.name === name)!;
    expect(await privateChangeMeets(product, repo("deploy"), w.dirs.deploy, await readChange(w.dirs.deploy, base, "HEAD"))).toEqual([]);
    const guard = () => publicGuard(product, repo("app"), w.dirs.app, git(w.dirs.app, "rev-parse", "HEAD").trim());
    // The landing of app's export reads the copy without what Ops cases holds now, and still reads the rest.
    const moved = (await guard()).identifiers!;
    expect(identifierIn(moved, MOVED)).toBeNull();
    expect(identifierIn(moved, IP)).toBe("an IP address from deploy");
    // Once no exported document holds it, the copy's counts again.
    await run(w.tools, "update_doc", { doc_id: ops.id, content: "The bot." });
    expect(identifierIn((await guard()).identifiers!, MOVED)).toBe("an IP address from deploy");
    await expect(run(w.tools, "create_doc", { title: "Again", content: `At ${MOVED}.` })).rejects.toThrow(/line 1: an IP address from deploy/);
  });

  it("judges a link to another document as the export writes it, without the linked id (AFK-6658)", async () => {
    // The private repo holds the GUID as a document's id, as an installation's export of a role's document does.
    const w = await published();
    const doc = await createDoc({ productId: w.product.id }, "Standard", `One.\nSee the [register](doc:${GUID}).\nTwo.`);
    await run(w.tools, "edit_doc", { doc_id: doc.id, old_string: "See the", new_string: "Read the" });
    expect((await getDoc(doc.id))!.content).toContain(`Read the [register](doc:${GUID}).`);
    await run(w.tools, "create_doc", { title: "Linking", content: `Read the [register](doc:${GUID}).` });
    await expect(run(w.tools, "edit_doc", { doc_id: doc.id, old_string: "Two.", new_string: `Two, as doc:${GUID} says.` })).rejects.toThrow(/line 3: a GUID from deploy/);
    await expect(run(w.tools, "edit_doc", { doc_id: doc.id, old_string: "[register]", new_string: `[register at ${IP}]` })).rejects.toThrow(/line 2: an IP address from deploy/);
  });

  it("leaves a role's own documents alone, which the export never carries", async () => {
    const w = await published();
    const ops = await createSession("product", w.product.id, "The ops manager", "ops_manager");
    const roleTools = roleDocsTools({ productId: w.product.id, roleJob: "ops_manager" }, ops.id);
    await run(roleTools, "create_doc", { title: "Ops standing holds", content: `The door is ${IP}.` });
  });
});
