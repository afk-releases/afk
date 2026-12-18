import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { setProductRole } from "@/lib/store/bound/products";
import { productTools } from "@/lib/harness-mcp";
import { sideDoorTools } from "./side-door";
import type { HarnessTool, TextTool } from "../harness-tool";
import { addedBackslashes, addedCards, addedChains, BACKSLASH_REWRITES, proseOnly, withVoice } from "./voice";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("../requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("../requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/*
 * AFK-6489: each tool that writes prose a person reads answers with the
 * possessive chains the call added, in the words around each, under `voice`,
 * and never with a count. Chains in code, quotes and block quotes are not the
 * writer's prose, and chains the old text already had are not the call's.
 */

const CHAINED = "The row shows its Inbox row's subject beside the ref.";
const CLEAN = "The row shows the subject its Inbox row shows.";
const QUOTED = [
  "A chain in code: `its Inbox row's subject`.",
  'A chain quoted: "the cell\'s Zot\'s mirrors".',
  "> its Inbox row's subject, quoted from a person",
  "```",
  "the cell's Zot's mirrors",
  "```",
].join("\n");

function tool(tools: HarnessTool[], name: string): TextTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found as TextTool;
}
const json = async (tools: HarnessTool[], name: string, args: object) => JSON.parse(String(await tool(tools, name).run(args as never)));

let n = 0;
async function aSession() {
  n += 1;
  const client = await createClient(`Voice ${n}`);
  const product = await createProduct(`Voiced ${n}`, { clientId: client.id });
  const session = await createSession("product", product.id, "An exploration");
  return { product, session, tools: await productTools(product.id, session.id) };
}

function expectNamed(answer: { voice?: { chains: string[]; rewrite: string } }, words: string, rewriteWith: string) {
  expect(answer.voice?.chains.some((c) => c.includes(words))).toBe(true);
  expect(answer.voice?.rewrite).toContain(rewriteWith);
  expect(JSON.stringify(answer.voice)).not.toMatch(/\b\d+ chains?\b|\bper \d/);
}

describe("the chains a text adds", () => {
  it("names a chain with the words around it", () => {
    expect(addedChains(CHAINED)).toEqual(["The row shows its Inbox row's subject beside the ref."]);
    expect(addedChains(CLEAN)).toEqual([]);
  });

  it("skips code spans, quotes, block quotes and fenced blocks", () => {
    expect(addedChains(QUOTED)).toEqual([]);
    expect(proseOnly(QUOTED).split("\n")).toHaveLength(QUOTED.split("\n").length);
  });

  it("leaves out a chain the old text already had, and names a second one", () => {
    expect(addedChains(CHAINED, CHAINED)).toEqual([]);
    expect(addedChains(`${CHAINED} Then the cell's Zot's mirrors.`, CHAINED)).toHaveLength(1);
  });

  it("adds the field to a prose answer as a line beneath it", () => {
    expect(withVoice("stored", [{ text: CHAINED }], "question")).toMatch(/^stored\n\{"voice":/);
    expect(withVoice("stored", [{ text: CLEAN }], "question")).toBe("stored");
  });
});

describe("a tool that writes prose answers with the chains it added", () => {
  it("add_todo: a chained body named, a clean one and a quoted one not", async () => {
    const { tools } = await aSession();
    expectNamed(await json(tools, "add_todo", { title: "A chained body", body: CHAINED }), "its Inbox row's subject", "edit_todo");
    expect(await json(tools, "add_todo", { title: "A clean body", body: CLEAN })).not.toHaveProperty("voice");
    expect(await json(tools, "add_todo", { title: "A quoted body", body: QUOTED })).not.toHaveProperty("voice");
  });

  it("add_todo through the side door, naming the product", async () => {
    const { product } = await aSession();
    expectNamed(await json(sideDoorTools(), "add_todo", { title: "Chained", body: CHAINED, product_id: product.id }), "row's subject", "edit_todo");
  });

  it("edit_todo reads new_string alone", async () => {
    const { tools } = await aSession();
    const filed = await json(tools, "add_todo", { title: "Edited", body: `${CHAINED}\n\nA line to edit.` });
    expect(await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "A line to edit.", new_string: "A line, edited." })).not.toHaveProperty("voice");
    expectNamed(
      await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "A line, edited.", new_string: "Then the cell's Zot's mirrors." }),
      "cell's Zot's mirrors",
      "edit_todo",
    );
  });

  it("update_todo names a new chain, not one the old text already had", async () => {
    const { tools } = await aSession();
    const filed = await json(tools, "add_todo", { title: "Updated", body: CHAINED });
    expect(await json(tools, "update_todo", { todo_id: filed.ref, body: `${CHAINED} More words.` })).not.toHaveProperty("voice");
    const said = await json(tools, "update_todo", { todo_id: filed.ref, body: `${CHAINED} Then the cell's Zot's mirrors.` });
    expect(said.voice.chains).toHaveLength(1);
    expectNamed(said, "cell's Zot's mirrors", "edit_todo");
  });

  it("create_doc, update_doc and edit_doc", async () => {
    const { product, tools } = await aSession();
    const doc = await json(tools, "create_doc", { title: "Voiced", content: CHAINED, product_id: product.id });
    expectNamed(doc, "row's subject", "edit_doc");
    expect(await json(tools, "update_doc", { doc_id: doc.id, content: `${CHAINED} More.` })).not.toHaveProperty("voice");
    expectNamed(await json(tools, "edit_doc", { doc_id: doc.id, old_string: "More.", new_string: "The cell's Zot's mirrors." }), "Zot's mirrors", "edit_doc");
  });

  it("create_epic, update_epic and set_title", async () => {
    const { tools } = await aSession();
    const epic = await json(tools, "create_epic", { title: "Voice", label: "Voice", body: CHAINED });
    expectNamed(epic, "row's subject", "update_epic");
    expect(await json(tools, "update_epic", { epic: epic.ref, body: CHAINED })).not.toHaveProperty("voice");
    expectNamed(await json(tools, "set_title", { title: "Fixing the cell's Zot's mirrors" }), "Zot's mirrors", "set_title");
  });

  it("add_journey and update_journey", async () => {
    const { session, tools } = await aSession();
    const yes = await appendSessionEvent(session.id, "question_answered", { question: "Add it?", labels: ["Add it"], by: { id: "p1", name: "Laurence" } });
    const journey = await json(tools, "add_journey", { title: "A digest is read", roles: ["reader"], why: CHAINED, answer: `event:${yes.seq}` });
    expectNamed(journey, "row's subject", "update_journey");
    expect(await json(tools, "update_journey", { journey: journey.ref, why: `${CHAINED} More.` })).not.toHaveProperty("voice");
  });

  it("file_ask and file_trust, the ops manager's todos", async () => {
    const { product } = await aSession();
    await setProductRole(product.id, "ops_manager", true);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
    await setDocAccepted(policy.id, true);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const opsTools = await productTools(product.id, ops.id);
    const work = await json(opsTools, "add_todo", { title: "Payments", body: CLEAN });
    const asked = await json(opsTools, "file_ask", {
      title: "A Stripe key",
      body: CLEAN,
      steps: [{ text: "Open the cell's Zot's mirrors page and press Invite." }],
      wall: "not_invited",
      platform: "Stripe",
      why: "the identity is not a member of Stripe",
      tried: "no Stripe key in the vaults; https://docs.stripe.com/api/restricted_keys",
      for: [work.ref],
    });
    expectNamed(asked, "Zot's mirrors", "show_ask_working");
    const working = { wall: "not_invited", platform: "Stripe", why: "the identity is not a member of Stripe", tried: "no Stripe key in the vaults; https://docs.stripe.com/api/restricted_keys" };
    const kept = await json(opsTools, "show_ask_working", { ask: asked.ref, ...working, steps: [{ text: "Open the cell's Zot's mirrors page and press Invite." }] });
    expect(kept).not.toHaveProperty("voice");
    const added = await json(opsTools, "show_ask_working", { ask: asked.ref, ...working, steps: [{ text: "Open the mirrors page and press Invite, then its row's subject's link." }] });
    expectNamed(added, "row's subject's link", "show_ask_working");
    const trust = await json(opsTools, "file_trust", {
      title: "Read stg's event log",
      body: CHAINED,
      for: [work.ref],
      old_string: "logs and get.",
      new_string: "logs, get, and a read-only query of the event log.",
    });
    expectNamed(trust, "row's subject", "draft_amendment");
  });

  it("set_acceptance, a new chain only", async () => {
    const { product } = await aSession();
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "Plan", "product_manager");
    const pmTools = await productTools(product.id, pm.id);
    const work = await json(pmTools, "add_todo", { title: "Criteria", body: CLEAN });
    const said = await json(pmTools, "set_acceptance", { on: work.ref, text: `1. ${CHAINED}\nNo journey: nothing a person sees changes.` });
    expectNamed(said, "row's subject", "set_acceptance");
    expect(await json(pmTools, "set_acceptance", { on: work.ref, text: `1. ${CHAINED}\n2. More.\nNo journey: nothing a person sees changes.` })).not.toHaveProperty("voice");
  });
});

/*
 * AFK-7231: a call that calls an item for a person a card is answered with
 * each, in the words around it, and the labels the Inbox shows, beside any
 * chains. An Activity card, a Settings card, the Kick-off card and a bank
 * card are left alone, as are cards the old text already had.
 */
const CARDED = "Laurence answered your card on AFK-12, so the Do can carry on.";
const PAGE_CARDS = [
  "The Do's card on Activity moves to Building.",
  "Paste it on the Credentials card in Settings.",
  "Its Activity card shows the wait, and the Kick-off card lists the steps.",
  "Pay with the bank card on file.",
  "A `card_deferred` event, and \"the card\" quoted.",
].join("\n");

function expectCarded(answer: { voice?: { cards?: string[]; cardRewrite?: string } }, words: string, rewriteWith: string) {
  expect(answer.voice?.cards?.some((c) => c.includes(words))).toBe(true);
  expect(answer.voice?.cardRewrite).toContain("a Question, a Command");
  expect(answer.voice?.cardRewrite).toContain(rewriteWith);
}

describe("the cards a text adds", () => {
  it("names a card for a person with the words around it", () => {
    expect(addedCards(CARDED)).toEqual(["Laurence answered your card on AFK-12, so the…"]);
    expect(addedCards("A stored card waits for you.")).toHaveLength(1);
    expect(addedCards("Cards to you rose this week.")).toHaveLength(1);
  });

  it("stays silent on an Activity card, a Settings card, a bank card, code and quotes", () => {
    expect(addedCards(PAGE_CARDS)).toEqual([]);
  });

  it("leaves out a card the old text already had", () => {
    expect(addedCards(CARDED, CARDED)).toEqual([]);
    expect(addedCards(`${CARDED} Then the question card.`, CARDED)).toHaveLength(1);
  });

  it("goes beside the chains, each with its own line", () => {
    const answer = JSON.parse(withVoice("{}", [{ text: `${CHAINED} ${CARDED}` }], "todo"));
    expect(answer.voice.chains).toHaveLength(1);
    expect(answer.voice.cards).toHaveLength(1);
    expect(answer.voice.cardRewrite).toContain("edit_todo");
    expect(JSON.parse(withVoice("{}", [{ text: CARDED }], "todo")).voice).not.toHaveProperty("chains");
  });
});

describe("a tool that writes to a person warns of a card, and not of a page's", () => {
  it("add_todo and edit_todo", async () => {
    const { tools } = await aSession();
    const filed = await json(tools, "add_todo", { title: "Carded", body: CARDED });
    expectCarded(filed, "your card on AFK-12", "edit_todo");
    expect(await json(tools, "add_todo", { title: "Paged", body: PAGE_CARDS })).not.toHaveProperty("voice");
    expectCarded(await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "so the Do", new_string: "so the stored card" }), "stored card", "edit_todo");
    expect(await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "can carry on.", new_string: "can carry on. Its Activity card moves." })).not.toHaveProperty("voice");
  });

  it("create_doc and edit_doc", async () => {
    const { product, tools } = await aSession();
    const doc = await json(tools, "create_doc", { title: "Carded", content: CARDED, product_id: product.id });
    expectCarded(doc, "your card", "edit_doc");
    expect(await json(tools, "create_doc", { title: "Paged", content: PAGE_CARDS, product_id: product.id })).not.toHaveProperty("voice");
    expectCarded(await json(tools, "edit_doc", { doc_id: doc.id, old_string: "carry on.", new_string: "carry on once the card is answered." }), "the card is answered", "edit_doc");
  });

  it("ask_questions and request_command", async () => {
    const { product, session } = await aSession();
    const ask = vi.fn(async () => '{"answers":[]}');
    const command = vi.fn(async () => '{"stored":true}');
    const tools = await productTools(product.id, session.id, undefined, { ask, command });
    const asked = await json(tools, "ask_questions", {
      questions: [{ question: "Should I put this on your card for tomorrow?", header: "Timing", options: [{ label: "Yes", recommended: true }, { label: "No" }] }],
    });
    expectCarded(asked, "your card for tomorrow", "next question");
    const paged = await json(tools, "ask_questions", {
      questions: [{ question: "Should the Do's card on Activity read Blocked?", header: "Column", options: [{ label: "Yes", recommended: true }, { label: "No" }] }],
    });
    expect(paged).not.toHaveProperty("voice");
    expectCarded(await json(tools, "request_command", { title: "Set a key", why: "It waits on your card until you run it.", command: "whoami" }), "your card until", "command");
    expect(await json(tools, "request_command", { title: "Set a key", why: "Paste the output on the Credentials card.", command: "whoami" })).not.toHaveProperty("voice");
  });

  it("file_ask", async () => {
    const { product } = await aSession();
    await setProductRole(product.id, "ops_manager", true);
    const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "On stg: logs and get.");
    await setDocAccepted(policy.id, true);
    const ops = await createSession("product", product.id, "Ops", "ops_manager");
    const opsTools = await productTools(product.id, ops.id);
    const work = await json(opsTools, "add_todo", { title: "Payments", body: CLEAN });
    const working = { wall: "not_invited", platform: "Stripe", why: "the identity is not a member of Stripe", tried: "no Stripe key in the vaults; https://docs.stripe.com/api/restricted_keys", for: [work.ref] };
    expectCarded(await json(opsTools, "file_ask", { title: "A Stripe key", body: CLEAN, steps: [{ text: "Press Invite, then answer the card." }], ...working }), "answer the card", "show_ask_working");
    expect(await json(opsTools, "file_ask", { title: "A Stripe key too", body: CLEAN, steps: [{ text: "Paste the key on the Credentials card." }], ...working })).not.toHaveProperty("voice");
  });
});

/*
 * AFK-8105: a backslash typed before a quote is stored as typed, so a call
 * that adds one outside code is answered with each, in the words around it,
 * and a line on taking it out. One in a code span or a fence is meant, and
 * one the old text already had is not the call's.
 */
const SLASHED = 'The run failed with \\"no such ref\\" at the push.';
const MEANT_SLASH = ['Run `echo \\"hi\\"` first.', "```", 'printf \\"done\\"', "```"].join("\n");

function expectSlashed(answer: { voice?: { backslashes?: string[]; backslashRewrite?: string } }, words: string, rewriteWith: string) {
  expect(answer.voice?.backslashes?.some((c) => c.includes(words))).toBe(true);
  expect(answer.voice?.backslashRewrite).toContain(rewriteWith);
}

describe("the backslash-quotes a text adds", () => {
  it("names each with the words around it, in quotes and block quotes too", () => {
    expect(addedBackslashes(SLASHED)).toEqual(['The run failed with \\"no such ref\\" at the…', '…failed with \\"no such ref\\" at the push.']);
    expect(addedBackslashes("> it said \\'done\\'")).toHaveLength(1);
    expect(addedBackslashes('The run failed with "no such ref".')).toEqual([]);
  });

  it("stays silent on a code span and a fence", () => {
    expect(addedBackslashes(MEANT_SLASH)).toEqual([]);
  });

  it("leaves out one the old text already had", () => {
    expect(addedBackslashes(SLASHED, SLASHED)).toEqual([]);
    expect(addedBackslashes(`${SLASHED} Then \\"another\\".`, SLASHED)).toHaveLength(1);
  });

  it("says how to take one out, each kind by its own tool, and to type the quote alone", () => {
    for (const [kind, line] of Object.entries(BACKSLASH_REWRITES)) {
      expect(line, kind).toContain("type the quote alone");
      expect(line, kind).toContain("A backslash that is meant goes in a code span.");
    }
    for (const kind of ["todo", "doc", "ask", "trust"] as const) {
      expect(BACKSLASH_REWRITES[kind]).toContain("the old_string carries the backslash as it was stored, and the new_string the quote alone");
    }
    expect(BACKSLASH_REWRITES.doc).toContain("edit_doc");
    for (const kind of ["question", "proposal", "gone", "command"] as const) {
      expect(BACKSLASH_REWRITES[kind]).not.toContain("old_string");
      expect(BACKSLASH_REWRITES[kind]).toMatch(/write the next/i);
    }
  });

  it("goes beside the chains and cards, each with its own line", () => {
    const answer = JSON.parse(withVoice("{}", [{ text: `${CHAINED} ${CARDED} ${SLASHED}` }], "todo"));
    expect(answer.voice.chains).toHaveLength(1);
    expect(answer.voice.cards).toHaveLength(1);
    expect(answer.voice.backslashes).toHaveLength(2);
    expect(answer.voice.backslashRewrite).toBe(BACKSLASH_REWRITES.todo);
  });
});

describe("a tool that writes text warns of a backslash typed before a quote", () => {
  it("add_todo, edit_todo and update_todo", async () => {
    const { tools } = await aSession();
    const filed = await json(tools, "add_todo", { title: "Slashed", body: SLASHED });
    expectSlashed(filed, "no such ref", "edit_todo");
    expect(await json(tools, "add_todo", { title: "Meant", body: MEANT_SLASH })).not.toHaveProperty("voice");
    expect(await json(tools, "update_todo", { todo_id: filed.ref, body: `${SLASHED} More.` })).not.toHaveProperty("voice");
    expectSlashed(await json(tools, "update_todo", { todo_id: filed.ref, body: `${SLASHED} Then \\"held\\". More.` }), "held", "edit_todo");
    expect(await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "at the push.", new_string: "at the second push." })).not.toHaveProperty("voice");
    expectSlashed(await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "second push.", new_string: 'push, \\"refused\\".' }), "refused", "edit_todo");
    expect(await json(tools, "edit_todo", { todo_id: filed.ref, old_string: "More.", new_string: "Run `git push \\\"origin\\\"`." })).not.toHaveProperty("voice");
  });

  it("create_doc, update_doc and edit_doc", async () => {
    const { product, tools } = await aSession();
    const doc = await json(tools, "create_doc", { title: "Slashed", content: SLASHED, product_id: product.id });
    expectSlashed(doc, "no such ref", "edit_doc");
    expect(await json(tools, "create_doc", { title: "Meant", content: MEANT_SLASH, product_id: product.id })).not.toHaveProperty("voice");
    expect(await json(tools, "update_doc", { doc_id: doc.id, content: `${SLASHED} More.` })).not.toHaveProperty("voice");
    expectSlashed(await json(tools, "update_doc", { doc_id: doc.id, content: `${SLASHED} Then \\"held\\".` }), "held", "edit_doc");
    expectSlashed(await json(tools, "edit_doc", { doc_id: doc.id, old_string: "Then", new_string: 'Then \\"again\\" and' }), "again", "edit_doc");
    expect(await json(tools, "edit_doc", { doc_id: doc.id, old_string: "and", new_string: "and `\\\"meant\\\"`" })).not.toHaveProperty("voice");
  });
});
