import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { sameRole } from "./asker";
import { listAllOpenDeferredQuestions, listOpenDeferredQuestions, markSubjectAskedOf, withdrawDeferredQuestion } from "./store/bound/deferred-questions";
import { getDesign } from "./store/bound/designs";
import { getEpicWithMembers } from "./store/bound/epics";
import { getProduct, getTodo, productsByIds } from "./store/bound/products";
import { getProposal, listProposals, openProposalForDesign } from "./store/bound/proposals";
import { getSession, sessionsByIds } from "./store/bound/sessions";
import { type DeferredQuestion, type StagedSubject } from "./domain/cards";
import { SUBJECT_ASKER_JOBS, type SessionJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import { type HarnessSession } from "./domain/sessions";
import { parseDesignLink } from "./design-ref";
import { bareRepoPath } from "./git-remote";
import { proposalDesign } from "./proposal-design";
import type { AskQuestionSpec, AskQuestionsInput } from "./question-types";

/**
 * A subject asker's question names its subject, and expires (AFK-1231, from
 * AFK-689's measure of the Inbox's first week). On a product whose product
 * manager is on, a pass's, the tech lead's, the UX manager's and the product
 * manager's questions (`SUBJECT_ASKER_JOBS`) hold no work, so nothing used to
 * withdraw one: 38 on one product carried from deck to deck in a week, long
 * after what they asked about had changed. So each names what it is about, a
 * todo or epic and the repo paths, and the park sweep withdraws its Inbox
 * card once that todo closes or one of the paths changes on main in afk's
 * remote, the git of record the lander writes. They were staged for the
 * sitting until AFK-1905, which made them Inbox cards and kept the rule.
 *
 * A product manager's question about an idea not yet filed (AFK-3500), as
 * it asks its architect before proposing, names the proposal instead: by its
 * id, or by the design it will be proposed from, since that is published
 * first. Its card goes once that proposal is settled.
 *
 * One asked before this has no subject: the next session of its asker's role
 * is told it (`subjectlessClause`), and either withdraws it or asks it again
 * with one; whatever it leaves is withdrawn once it ends.
 */

/** How the sweep words a question asked before these questions named a subject, once its role's next session has ended. */
export const SUBJECTLESS_NOTE = "asked before these questions named a subject; ask again if it still applies";

const exec = promisify(execFile);

async function git(bare: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["-C", bare, ...args], { cwd: tmpdir(), timeout: 30_000, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Which repo a subject's path is in, and the path within it: on a product
 * with several repos it starts with the repo's directory name; on one with a
 * single repo it may be bare. Throws the refusal the asker reads.
 */
function placePath(product: Product, raw: string): { repo: string; path: string } {
  const clean = raw.trim().replace(/^\.?\/+/, "");
  if (!clean || clean.split("/").includes("..")) throw new Error(`"${raw}" is not a path in one of this product's repos`);
  const [head, ...rest] = clean.split("/");
  const named = product.repos.find((r) => r.name === head);
  if (named && rest.length > 0) return { repo: named.name, path: rest.join("/") };
  if (product.repos.length === 1) return { repo: product.repos[0].name, path: clean };
  const names = product.repos.map((r) => `"${r.name}/"`).join(", ");
  throw new Error(
    product.repos.length === 0
      ? `"${raw}": this product has no repo, so a subject names a todo or epic ref instead`
      : `"${raw}": this product has several repos, so a subject's path starts with the repo's directory — one of ${names}`,
  );
}

/**
 * A question's subject made ready to store (AFK-1231): its ref checked as one
 * of this product's own todos or epics, each path placed in its repo, and
 * the commit main is at on afk's remote recorded beside it; its proposal
 * checked as one this asker may name (AFK-3500). Null where the question
 * names none. Throws the refusal the asker reads.
 */
export async function resolveSubject(productId: string, spec: AskQuestionSpec["subject"], askerId: string): Promise<StagedSubject | null> {
  if (!spec || (!spec.ref && !(spec.paths?.length) && !spec.proposal)) return null;
  const product = await getProduct(productId);
  if (!product) throw new Error("this session's product is gone");
  let ref: string | null = null;
  let todoId: string | null = null;
  if (spec.ref) {
    const todo = await getTodo(spec.ref);
    if (todo && todo.productId === productId) {
      ref = todo.ref;
      todoId = todo.id;
    } else {
      const epic = await getEpicWithMembers(spec.ref);
      if (!epic || epic.epic.productId !== productId) {
        throw new Error(`subject "${spec.ref}" is not a todo or epic of this product — name one of its own refs`);
      }
      ref = epic.epic.ref;
    }
  }
  const bases = new Map<string, string | null>();
  const paths: StagedSubject["paths"] = [];
  for (const raw of spec.paths ?? []) {
    const { repo, path } = placePath(product, raw);
    if (!bases.has(repo)) bases.set(repo, await mainOf(product, repo));
    paths.push({ repo, path, base: bases.get(repo) ?? null });
  }
  const proposal = spec.proposal ? await placeProposal(productId, spec.proposal, askerId) : {};
  return { ref, todoId, paths, ...proposal };
}

/**
 * The proposal a subject names (AFK-3500): an open one of this product by
 * its id, or, by its id or a `design:` link, a design the asker could
 * propose it from (`proposalDesign`, as `propose` decides it); a design an
 * open proposal is drawn on names that proposal. Throws the refusal the
 * asker reads.
 */
async function placeProposal(productId: string, raw: string, askerId: string): Promise<{ proposalId: string } | { designId: string }> {
  const id = parseDesignLink(raw)?.id ?? raw.trim();
  const proposal = await getProposal(id);
  if (proposal && proposal.productId === productId) {
    if (proposal.state !== "open") throw new Error(`proposal ${id} is ${proposal.state} already, so a question about it has nothing to wait on`);
    return { proposalId: proposal.id };
  }
  const found = await proposalDesign(id, productId, askerId);
  if (found) {
    const open = await openProposalForDesign(found.design.id);
    return open ? { proposalId: open.id } : { designId: found.design.id };
  }
  throw new Error(`subject proposal "${raw}" is not a proposal of this product, nor the design of one not yet proposed — name its id, or its design's`);
}

/** The commit main is at on afk's remote for this repo, or null where it has none there. */
async function mainOf(product: Product, repo: string): Promise<string | null> {
  const bare = bareRepoPath(product.slug, repo);
  if (!existsSync(/*turbopackIgnore: true*/ bare)) return null;
  return await git(bare, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
}

/**
 * Why a subject asker's batch is refused (AFK-1231), or null where it may go:
 * off a user's turn, every question it puts names its subject, routed ones
 * too, since what another role sends back reaches the Inbox as the asker's.
 * A subject that names nothing of this product is refused with why.
 */
export async function subjectRefusal(productId: string, input: AskQuestionsInput, askerId: string): Promise<string | null> {
  const missing = input.questions.findIndex((q) => !q.subject || (!q.subject.ref && !(q.subject.paths?.length) && !q.subject.proposal));
  if (missing !== -1) {
    const q = input.questions[missing];
    return `question ${missing + 1} ("${q.header ?? q.question.slice(0, 40)}") names no subject. The user is not in this conversation, so what you ask waits for them as a card in their Inbox, and a question of yours names what it is about — \`subject: { ref, paths, proposal }\`: the todo or epic it concerns, and/or the repo paths it is about, or \`proposal\`: a proposal's id, or the id of the design it will be proposed from — so its card is withdrawn once that todo closes, those paths change on main or that proposal is settled, rather than waiting on after it no longer applies. Nothing was put to the user.`;
  }
  for (const [i, q] of input.questions.entries()) {
    try {
      await resolveSubject(productId, q.subject, askerId);
    } catch (e) {
      return `question ${i + 1}: ${e instanceof Error ? e.message : String(e)}. Nothing was put to the user.`;
    }
  }
  return null;
}

/** A question stored on a product, as every subject asker's is. */
type ProductQuestion = DeferredQuestion & { productId: string };

/** Whether a stored question is a subject asker's, by its product and asker: not a command, a card or a certification. */
function watched(q: ProductQuestion, products: Map<string, Product>, sessions: Map<string, HarnessSession>): boolean {
  if (q.command || q.card || q.certifies) return false;
  if (!products.get(q.productId)?.rolesOn.includes("product_manager")) return false;
  const asker = sessions.get(q.sessionId);
  return !!asker && SUBJECT_ASKER_JOBS.includes(asker.job);
}

/** What moved under a subject, as the withdrawal's note says it; null while nothing has. */
async function movedOn(q: ProductQuestion, product: Product): Promise<string | null> {
  const subject = q.subject!;
  const proposal = await proposalSettled(q, subject);
  if (proposal) return proposal;
  if (subject.ref) {
    if (subject.todoId) {
      const todo = await getTodo(subject.todoId);
      if (!todo || todo.state === "closed") return `${subject.ref} closed`;
    } else {
      const epic = await getEpicWithMembers(subject.ref);
      if (!epic) return `${subject.ref} is gone`;
      if (epic.members.length > 0 && epic.members.every((m) => m.state === "closed")) return `${subject.ref} closed`;
    }
  }
  for (const p of subject.paths) {
    const bare = bareRepoPath(product.slug, p.repo);
    if (!existsSync(/*turbopackIgnore: true*/ bare)) continue;
    const range = p.base ? [`${p.base}..HEAD`] : ["HEAD"];
    const sha = await git(bare, ["log", "-1", "--format=%h", ...range, "--", p.path]);
    if (sha) return `\`${p.path}\` changed in ${sha}`;
  }
  return null;
}

/**
 * Whether the proposal a subject names is settled (AFK-3500), as the note
 * says it: by its id, once it is no longer open; by its design, once a
 * proposal drawn on it since the question was asked is, or the design is gone.
 */
async function proposalSettled(q: ProductQuestion, subject: StagedSubject): Promise<string | null> {
  if (subject.proposalId) {
    const p = await getProposal(subject.proposalId);
    if (!p) return "its proposal is gone";
    return p.state === "open" ? null : `proposal "${p.title}" ${p.state}`;
  }
  if (!subject.designId) return null;
  if (!(await getDesign(subject.designId))) return "its proposal's design is gone";
  const since = Date.parse(q.createdAt);
  const settled = (await listProposals(q.productId)).find(
    (p) => p.designId === subject.designId && p.state !== "open" && Date.parse(p.createdAt) >= since,
  );
  return settled ? `proposal "${settled.title}" ${settled.state}` : null;
}

/**
 * Withdraw every subject asker's question whose subject has moved on
 * (AFK-1231) — its todo or epic closed, one of its paths changed on main, or
 * its proposal settled —
 * and every one with no subject whose role's told session has ended. The
 * park sweep's, each tick. Through the one withdraw path, with a note naming
 * what moved, so its Inbox card goes; a held deck's slide of a question
 * staged before AFK-1905 stays as that sitting's record. Returns how many it
 * withdrew.
 */
export async function withdrawMovedSubjects(productId?: string): Promise<number> {
  const open = productId ? await listOpenDeferredQuestions(productId) : await listAllOpenDeferredQuestions();
  // A client session's question names no subject a product watches (AFK-8606).
  const named = open.filter((q): q is ProductQuestion => q.productId !== null && !!(q.subject || q.subjectAskedOf));
  if (named.length === 0) return 0;
  const [products, sessions] = await Promise.all([
    productsByIds(named.map((q) => q.productId)),
    sessionsByIds(named.flatMap((q) => [q.sessionId, ...(q.subjectAskedOf ? [q.subjectAskedOf] : [])])),
  ]);
  let withdrawn = 0;
  const settled: DeferredQuestion[] = [];
  for (const q of named) {
    if (!watched(q, products, sessions)) continue;
    let note: string | null;
    if (q.subject) note = await movedOn(q, products.get(q.productId)!);
    else {
      const told = sessions.get(q.subjectAskedOf!);
      note = !told || told.status === "ended" || told.status === "error" ? SUBJECTLESS_NOTE : null;
    }
    if (!note) continue;
    if (!(await withdrawDeferredQuestion(q.id, note, { keepHeldSlides: true }))) continue;
    withdrawn++;
    if (q.batchId) settled.push(q);
  }
  // A batch's answers wait for the rest of it (AFK-761): taking back its
  // last open question settles it, so what was answered is told.
  if (settled.length > 0) {
    const { answerDelivery } = await import("./answer-delivery");
    for (const q of settled) await answerDelivery.deliverAnswersOf(q);
  }
  return withdrawn;
}

/**
 * This product's open questions of this asker's role that name no
 * subject (AFK-1231): what its next session is told to settle. Stamped as
 * asked of this session, so the sweep withdraws what it leaves once it ends.
 */
export async function subjectlessFor(productId: string, sessionId: string): Promise<DeferredQuestion[]> {
  const self = await getSession(sessionId);
  const product = await getProduct(productId);
  if (!self || !product?.rolesOn.includes("product_manager") || !SUBJECT_ASKER_JOBS.includes(self.job)) return [];
  const open = (await listOpenDeferredQuestions(productId)).filter((q) => !q.subject && !q.command && !q.card && !q.certifies);
  if (open.length === 0) return [];
  const askers = await sessionsByIds(open.map((q) => q.sessionId));
  const mine = open.filter((q) => {
    const asker = askers.get(q.sessionId);
    return !!asker && SUBJECT_ASKER_JOBS.includes(asker.job) && sameRole(asker.job, self.job);
  });
  await markSubjectAskedOf(mine.map((q) => q.id), sessionId);
  return mine;
}

/** What a subject asker's briefing says of its role's subjectless questions (AFK-1231); null where there are none. */
export function subjectlessClause(questions: DeferredQuestion[]): string | null {
  if (questions.length === 0) return null;
  const lines = questions.map((q) => `- ${q.id}: ${q.header ? `${q.header} — ` : ""}${q.question.length > 200 ? `${q.question.slice(0, 199)}…` : q.question}`);
  return [
    `Your role has ${questions.length} question${questions.length === 1 ? "" : "s"} still waiting for the user that name${questions.length === 1 ? "s" : ""} no subject, asked before its questions had to. For each, this session either takes it back with \`withdraw_questions\` (by the id below) because it no longer applies, or withdraws it and asks it again with \`ask_questions\` naming its \`subject\`. Whatever is still without a subject once this session ends is withdrawn by the platform, with the note "${SUBJECTLESS_NOTE}".`,
    ...lines,
  ].join("\n");
}
