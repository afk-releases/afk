import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as storeDecks from "@/lib/store/bound/decks";
import * as storeDeferredQuestions from "@/lib/store/bound/deferred-questions";
import * as storeDesigns from "@/lib/store/bound/designs";
import * as storeProducts from "@/lib/store/bound/products";
import * as storeProposals from "@/lib/store/bound/proposals";
import * as storeSessions from "@/lib/store/bound/sessions";
import * as storeTodoWrites from "@/lib/store/bound/todo-writes";
import { storedCards } from "@/lib/deferred-questions";
import { bareRepoPath } from "@/lib/git-remote";
import "@/lib/session-manager"; // hands the launch specs their manager (AFK-5218)
import { roleCardRefusal } from "@/lib/session-specs";
import { SUBJECTLESS_NOTE, resolveSubject, subjectlessFor, withdrawMovedSubjects } from "@/lib/staged-subjects";
import { withdrawQuestionsTools } from "@/lib/tools/withdraw-questions";
import type { AskQuestionsInput } from "@/lib/question-types";

/**
 * A subject asker's question names its subject, and expires (AFK-1231): the
 * tech lead's question to a user who is away, an Inbox card since AFK-1905,
 * is withdrawn with a note once the todo it names closes or a path it names
 * changes on main in afk's remote; one without a subject is refused, and one
 * asked before subjects is told to the role's next session and withdrawn
 * once that session ends.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "afk-staged-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

/** A product holding a sitting, with one repo whose bare copy on afk's remote has a commit on main, and a tech lead's session. */
async function aSitting(repos = ["till"]) {
  const product = await storeProducts.createProduct(`Staged ${crypto.randomUUID()}`);
  await storeProducts.setProductRole(product.id, "product_manager", true);
  await storeProducts.setProductRole(product.id, "tech_lead", true);
  const work = mkdtempSync(path.join(scratch, "work-"));
  for (const name of repos) {
    await storeProducts.createProductRepo(product.id, name);
    const bare = bareRepoPath(product.slug, name);
    mkdirSync(path.dirname(bare), { recursive: true });
    git(scratch, "init", "--quiet", "--bare", "--initial-branch=main", bare);
    const dir = path.join(work, name);
    git(scratch, "clone", "--quiet", bare, dir);
    mkdirSync(path.join(dir, "src/till"), { recursive: true });
    writeFileSync(path.join(dir, "src/till/basket.ts"), "export {};\n");
    writeFileSync(path.join(dir, "README.md"), "till\n");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "first");
    git(dir, "push", "--quiet", "origin", "HEAD:main");
  }
  const lead = await storeSessions.createSession("product", product.id, "Tech lead", "tech_lead");
  return { product: (await storeProducts.getProduct(product.id))!, lead, work };
}

/** A commit on main touching this file. */
function change(work: string, repo: string, file: string): string {
  const dir = path.join(work, repo);
  writeFileSync(path.join(dir, file), `changed ${crypto.randomUUID()}\n`);
  git(dir, "commit", "--quiet", "-am", "change");
  git(dir, "push", "--quiet", "origin", "HEAD:main");
  return git(dir, "rev-parse", "--short", "HEAD");
}

async function stage(productId: string, sessionId: string, question: string, subject: { ref?: string; paths?: string[]; proposal?: string } | null) {
  return await storeDeferredQuestions.deferQuestion({
    productId,
    todoId: null,
    sessionId,
    question,
    options: [{ label: "Yes", recommended: true }, { label: "No" }],
    subject: subject ? await resolveSubject(productId, subject, sessionId) : null,
  });
}

const batch = (subject?: { ref?: string; paths?: string[]; proposal?: string }): AskQuestionsInput => ({
  questions: [{ question: "Split the basket?", header: "Basket", options: [{ label: "Yes", recommended: true }, { label: "No" }], ...(subject ? { subject } : {}) }],
});

describe("a subject asker's question names its subject (AFK-1231)", () => {
  it("refuses a tech lead's off-turn batch without one, and a ref that is not the product's", async () => {
    const { product, lead } = await aSitting();
    const todo = await storeTodoWrites.createTodo(product.id, "Basket rules", { creator: "human" });
    expect(await roleCardRefusal(lead.id, "tech_lead", batch())).toMatch(/names no subject/);
    // Routed to another role, it still names one: what comes back is its card.
    const routed = batch();
    routed.questions[0].kind = "ops";
    expect(await roleCardRefusal(lead.id, "tech_lead", routed)).toMatch(/names no subject/);
    const other = await storeProducts.createProduct(`Other ${crypto.randomUUID()}`);
    const elsewhere = await storeTodoWrites.createTodo(other.id, "Not here", { creator: "human" });
    expect(await roleCardRefusal(lead.id, "tech_lead", batch({ ref: elsewhere.ref }))).toMatch(/not a todo or epic of this product/);
    expect(await roleCardRefusal(lead.id, "tech_lead", batch({ ref: todo.ref }))).toBeNull();
    expect(await roleCardRefusal(lead.id, "tech_lead", batch({ paths: ["src/till/basket.ts"] }))).toBeNull();
  });

  it("asks a path's repo on a product with several", async () => {
    const { product, lead } = await aSitting(["api", "web"]);
    expect(await roleCardRefusal(lead.id, "tech_lead", batch({ paths: ["src/till/basket.ts"] }))).toMatch(/starts with the repo's directory/);
    const subject = await resolveSubject(product.id, { paths: ["web/src/till/basket.ts"] }, lead.id);
    expect(subject!.paths).toEqual([{ repo: "web", path: "src/till/basket.ts", base: expect.stringMatching(/^[0-9a-f]{40}$/) }]);
  });
});

describe("a subject asker's card is withdrawn once its subject moves on (AFK-1231)", () => {
  it("is an Inbox card until its todo closes, then goes saying so, and no deck takes it (AFK-1905)", async () => {
    const { product, lead } = await aSitting();
    const todo = await storeTodoWrites.createTodo(product.id, "Basket rules", { creator: "human" });
    const q = await stage(product.id, lead.id, "Split the basket?", { ref: todo.ref });
    const deck = await storeDecks.createDeck(product.id);
    expect((await storedCards()).map((c) => c.id)).toContain(q.id);
    expect(await withdrawMovedSubjects(product.id)).toBe(0);

    await storeTodoWrites.setTodoState(BY_PLATFORM, todo.id, "closed");
    expect(await withdrawMovedSubjects(product.id)).toBe(1);
    expect(await storeDeferredQuestions.getDeferredQuestion(q.id)).toMatchObject({ withdrawnReason: `${todo.ref} closed` });
    expect((await storedCards()).map((c) => c.id)).not.toContain(q.id);
    expect(await storeDecks.listSlidesForDeck(deck.id)).toEqual([]);
  });

  it("goes once a commit on main changes its path, and not for another path", async () => {
    const { product, lead, work } = await aSitting();
    const q = await stage(product.id, lead.id, "Split the basket?", { paths: ["src/till/basket.ts"] });
    change(work, "till", "README.md");
    expect(await withdrawMovedSubjects(product.id)).toBe(0);
    const sha = change(work, "till", "src/till/basket.ts");
    expect(await withdrawMovedSubjects()).toBeGreaterThanOrEqual(1);
    expect(await storeDeferredQuestions.getDeferredQuestion(q.id)).toMatchObject({ withdrawnReason: `\`src/till/basket.ts\` changed in ${sha}` });
  });

  it("keeps a held deck's slide as that sitting's record, and the next deck does not carry it", async () => {
    const { product, lead } = await aSitting();
    const todo = await storeTodoWrites.createTodo(product.id, "Basket rules", { creator: "human" });
    const q = await stage(product.id, lead.id, "Split the basket?", { ref: todo.ref });
    const held = await storeDecks.createDeck(product.id);
    // A slide staged before AFK-1905, as a past deck holds one.
    await storeDecks.addSlide(held.id, { kind: "question", title: "Tech lead asks", line: "", questionId: q.id });
    await storeDecks.holdCurrentDeck(product.id);
    await storeTodoWrites.setTodoState(BY_PLATFORM, todo.id, "closed");
    expect(await withdrawMovedSubjects(product.id)).toBe(1);
    expect((await storeDeferredQuestions.getDeferredQuestion(q.id))!.withdrawnAt).not.toBeNull();
    const [kept] = await storeDecks.listSlidesForDeck(held.id);
    expect(kept.outcome).not.toBe("withdrawn");
    const next = await storeDecks.createDeck(product.id);
    expect(await storeDecks.listSlidesForDeck(next.id)).toEqual([]);
  });

  it("leaves a carded question alone, whatever it names", async () => {
    const { product } = await aSitting();
    const todo = await storeTodoWrites.createTodo(product.id, "Basket rules", { creator: "human" });
    const ops = await storeSessions.createSession("product", product.id, "Ops manager", "ops_manager");
    const q = await stage(product.id, ops.id, "Restart the till?", { ref: todo.ref });
    await storeTodoWrites.setTodoState(BY_PLATFORM, todo.id, "closed");
    await withdrawMovedSubjects(product.id);
    expect((await storeDeferredQuestions.getDeferredQuestion(q.id))!.withdrawnAt).toBeNull();
  });
});

describe("the staged questions asked before subjects (AFK-1231)", () => {
  it("are told to the role's next session, which may take them back, and the rest go once it ends", async () => {
    const { product, lead } = await aSitting();
    const kept = await stage(product.id, lead.id, "Rename the till?", null);
    const dropped = await stage(product.id, lead.id, "Drop the basket?", null);
    await storeSessions.setSessionStatus(lead.id, "ended");
    // Nobody has been told yet, so nothing goes.
    expect(await withdrawMovedSubjects(product.id)).toBe(0);

    const next = await storeSessions.createSession("product", product.id, "Tech lead", "tech_lead");
    expect((await subjectlessFor(product.id, next.id)).map((q) => q.id)).toEqual([kept.id, dropped.id]);
    const [withdraw] = withdrawQuestionsTools(product.id, next.id);
    const out = JSON.parse(String(await withdraw.run({ questions: [dropped.id], reason: "the basket stays" } as never)));
    expect(out.withdrawn).toBe(1);
    expect(await withdrawMovedSubjects(product.id)).toBe(0);

    await storeSessions.setSessionStatus(next.id, "ended");
    expect(await withdrawMovedSubjects(product.id)).toBe(1);
    expect(await storeDeferredQuestions.getDeferredQuestion(kept.id)).toMatchObject({ withdrawnReason: SUBJECTLESS_NOTE });
  });
});

describe("a question about a proposal names the proposal (AFK-3500)", () => {
  const MANIFEST = { title: "Guests", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 1440, h: 900 }], notes: [] };

  /** A product with no repo, its product manager's session, and a design that session drafted for a proposal. */
  async function aDraft() {
    const { product } = await aSitting([]);
    const pm = await storeSessions.createSession("product", product.id, "Product manager", "product_manager");
    const { design } = await storeDesigns.publishDesign({ owner: { sessionId: pm.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: pm.id });
    return { product, pm, design };
  }

  const propose = (productId: string, designId: string) =>
    storeProposals.createProposal({ productId, title: "Guests order", line: "A guest orders without an account", points: [], designId, version: 1, sessionId: null });

  it("lets a product manager name the design of a proposal it has not proposed yet, on a product with no repo", async () => {
    const { product, pm, design } = await aDraft();
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: design.id }))).toBeNull();
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: `design:${design.id}@1` }))).toBeNull();
    expect(await resolveSubject(product.id, { proposal: design.id }, pm.id)).toEqual({ ref: null, todoId: null, paths: [], designId: design.id });
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: crypto.randomUUID() }))).toMatch(/not a proposal of this product/);
  });

  it("refuses another product's proposal or design, and a settled proposal", async () => {
    const { product, pm, design } = await aDraft();
    const other = await aDraft();
    const theirs = await propose(other.product.id, other.design.id);
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: theirs.id }))).toMatch(/not a proposal of this product/);
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: other.design.id }))).toMatch(/not a proposal of this product/);
    const mine = await propose(product.id, design.id);
    expect(await resolveSubject(product.id, { proposal: mine.id }, pm.id)).toMatchObject({ proposalId: mine.id });
    // Named by its design once it is proposed, it is the proposal that is watched.
    expect(await resolveSubject(product.id, { proposal: design.id }, pm.id)).toMatchObject({ proposalId: mine.id });
    await storeProposals.withdrawProposal(mine.id, "merged");
    // Another session's draft is not one this asker could propose from, as `propose` decides it.
    const peer = await storeSessions.createSession("product", product.id, "Tech lead", "tech_lead");
    const { design: theirDraft } = await storeDesigns.publishDesign({ owner: { sessionId: peer.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: peer.id });
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: theirDraft.id }))).toMatch(/not a proposal of this product/);
    expect(await roleCardRefusal(pm.id, "product_manager", batch({ proposal: mine.id }))).toMatch(/is withdrawn already/);
  });

  it("is withdrawn once the proposal drawn on its design is settled, and not while it is open", async () => {
    const { product, pm, design } = await aDraft();
    const q = await stage(product.id, pm.id, "Who orders as a guest?", { proposal: design.id });
    expect(await withdrawMovedSubjects(product.id)).toBe(0);
    const made = await propose(product.id, design.id);
    expect(await withdrawMovedSubjects(product.id)).toBe(0);
    await storeProposals.answerProposal(made.id, "rejected", null, { id: "p1", name: "Sam" });
    expect(await withdrawMovedSubjects(product.id)).toBe(1);
    expect(await storeDeferredQuestions.getDeferredQuestion(q.id)).toMatchObject({ withdrawnReason: 'proposal "Guests order" rejected' });
  });

  it("is withdrawn once the proposal it names by id is accepted", async () => {
    const { product, pm, design } = await aDraft();
    const made = await propose(product.id, design.id);
    const q = await stage(product.id, pm.id, "Who orders as a guest?", { proposal: made.id });
    expect(await withdrawMovedSubjects(product.id)).toBe(0);
    await storeProposals.answerProposal(made.id, "accepted", null, { id: "p1", name: "Sam" });
    expect(await withdrawMovedSubjects(product.id)).toBe(1);
    expect(await storeDeferredQuestions.getDeferredQuestion(q.id)).toMatchObject({ withdrawnReason: 'proposal "Guests order" accepted' });
  });

  it("does not count a proposal on its design settled before it was asked", async () => {
    const { product, pm, design } = await aDraft();
    const earlier = await propose(product.id, design.id);
    await storeProposals.withdrawProposal(earlier.id, "overtaken");
    const q = await stage(product.id, pm.id, "Who orders as a guest?", { proposal: design.id });
    expect(await withdrawMovedSubjects(product.id)).toBe(0);
    expect((await storeDeferredQuestions.getDeferredQuestion(q.id))!.withdrawnAt).toBeNull();
  });
});
