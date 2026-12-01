import { addSlide, createDeck, holdCurrentDeck } from "../store/bound/decks";
import { publishDesign } from "../store/bound/designs";
import { createEpic, setTodoEpic } from "../store/bound/epics";
import { endRecording, markJourneysChanged, recordingsOf, startRecording } from "../store/bound/journey-recordings";
import { addJourney } from "../store/bound/journeys";
import { signInPerson } from "../store/bound/people";
import { currentPlaceNext, preparePlaceNext, requestPlaceNext } from "../store/bound/place-next";
import { setProductRole } from "../store/bound/products";
import { createProposal } from "../store/bound/proposals";
import { askLetThrough, letThroughsOf } from "../store/bound/journey-answers";
import { endStill, nameStill, queueStill, startTakingQueued, startTakingStill } from "../store/bound/stills";
import { createTodo } from "../store/bound/todo-writes";
import { type RoleJob } from "../domain/jobs";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { PERSON_HEADER } from "../sign-in";
import { liveRoles } from "../role-sessions";
import type { ActionBudget, Board, Call } from "./harness";

/**
 * The first product runs its product manager, ops manager and UX manager, so
 * what a press tells or wakes reaches one. The second runs none, so a
 * journey's or a still's Redirect there starts an exploration instead.
 */
export async function setupRoles(b: Board) {
  const [p] = b.products;
  for (const role of ["product_manager", "ops_manager", "ux_manager"] as RoleJob[]) await setProductRole(p.id, role, true);
  b.kept.person = (await signInPerson({ issuer: "action-budgets", subject: "person", name: "A person" })).id;
  b.kept.design = await design(b, "The Roadmap");
}

/** A design of its own on the first product: a product's design carries one open proposal at a time. */
async function design(b: Board, title = `A design ${b.step}`) {
  const { design } = await publishDesign({
    owner: { productId: b.products[0].id },
    manifest: { title, boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] },
    files: [],
    note: "The first.",
    sessionId: null,
  });
  return design.id;
}

/** A person's press, as the proxy names them: every one of these routes is a person's alone, or records who pressed. */
const person = (b: Board) => ({ [PERSON_HEADER]: `person:${b.kept.person}` });

/**
 * End the role live on a product, uncounted, so each press finds none: a
 * quiet session never finishes its turn, and a role mid-turn refuses a wake.
 * Ending a product manager holds its deck, as End does.
 */
async function endRole(productId: string, job: RoleJob) {
  await (await liveRoles.liveRoleOf(productId, job))?.endByHand();
}

/** A fresh kick-off deck on the first product, nobody live on it: a journey slide, then a note last. */
async function sitting(b: Board) {
  const pid = b.products[0].id;
  await endRole(pid, "product_manager");
  const deck = await createDeck(pid);
  const journey = await addSlide(deck.id, { kind: "journey", title: `A journey ${b.step}`, line: "Walk the board.", steps: ["Open the board", "File a todo"] });
  const note = await addSlide(deck.id, { kind: "note", title: `A note ${b.step}`, line: "That's all." });
  return { pid, deck, journey, note };
}

/** A sitting's write, on a fresh deck. */
function inSitting(body: (s: Awaited<ReturnType<typeof sitting>>) => unknown) {
  return async (b: Board): Promise<Call> => {
    const s = await sitting(b);
    return { params: { id: s.pid }, body: body(s), headers: person(b) };
  };
}

/** A fresh open proposal from the product manager on the first product, on a design of its own. */
async function proposal(b: Board) {
  const pid = b.products[0].id;
  await endRole(pid, "product_manager");
  const made = await createProposal({ productId: pid, title: `A proposal ${b.step}`, line: "Its line.", points: ["A point"], designId: await design(b), version: 1, sessionId: null });
  return { pid, id: made.id };
}

/**
 * The first product's What to place next, open and prepared afresh: a new
 * version of the one already open, or a new one once the last was placed.
 * It lists a fresh epic with an open member to place and an open proposal that waits.
 */
async function placeNext(b: Board) {
  const pid = b.products[0].id;
  await endRole(pid, "product_manager");
  const at = (await currentPlaceNext(pid)) ?? (await requestPlaceNext(pid, null, null));
  const epic = await createEpic({ productId: pid, title: `Listed next ${b.step}` });
  // An open member, so it has a row on the Roadmap to place.
  await setTodoEpic(BY_PLATFORM, (await createTodo(pid, `Member of listed next ${b.step}`, BY_HUMAN, "An epic's open member.")).id, epic.id);
  const waits = await createProposal({ productId: pid, title: `Waits ${b.step}`, line: "Its line.", points: [], designId: await design(b), version: 1, sessionId: null });
  // Both rows name a milestone the item adds, with a journey (AFK-12526), so Place in this order files it, adds the journey and puts the epic into it.
  const added = { todoId: null, ref: null, title: `The first ${b.step}`, delivers: "What it delivers.", doneWhen: ["It is live."], journeys: [{ title: `A person does it ${b.step}`, roles: ["Member"], why: "It matters." }], roadmapPosition: 1 };
  const prepared = await preparePlaceNext(at!.id, {
    rows: [
      { epicId: epic.id, proposalId: null, milestone: added.title, milestoneId: null, addsMilestone: true, line: "An epic to place." },
      { epicId: null, proposalId: waits.id, milestone: added.title, milestoneId: null, addsMilestone: true, line: "The proposal's work." },
    ],
    milestones: [added],
    runOutAt: null,
    perDay: null,
    sessionId: null,
  });
  return { pid, id: prepared!.id };
}

/** A fresh journey on a product, recorded at a commit with two steps, as the recordings sweep leaves one. */
async function journey(b: Board, which = 0) {
  const pid = b.products[which].id;
  if (which === 0) await endRole(pid, "product_manager");
  const made = await addJourney({ productId: pid, title: `A journey ${b.step}`, roles: ["Admin"], why: "Most work starts as a conversation." });
  await markJourneysChanged(pid, "app", [{ ref: made.ref, reason: "A landing changed it." }]);
  const [waiting] = await recordingsOf(made.id, 1);
  await startRecording(waiting.id, "a".repeat(40));
  await endRecording(waiting.id, { state: "recorded", file: `${waiting.id}.webm`, durationMs: 4000, steps: [{ title: "Open the board", offsetMs: 0 }, { title: "File a todo", offsetMs: 2000 }] });
  return { pid, ref: made.ref, recording: waiting.id };
}

/** A fresh still of a product's hub todo, taken at a commit, as the stills sweep leaves one. */
async function still(b: Board, which = 0) {
  const p = b.products[which];
  if (which === 0) await endRole(p.id, "product_manager");
  const named = await nameStill({ productId: p.id, todoId: p.hub.id, todoRef: p.hub.ref, repoName: `app-${b.step}`, line: "the board, empty", check: "e2e", test: { file: "e2e/board.spec.ts", name: "the board, empty" }, attachment: "still", sessionId: null });
  await startTakingStill(named.id, "landing", "a".repeat(40));
  await endStill(named.id, { state: "taken", file: `${named.id}.png`, mediaType: "image/png" });
  return { pid: p.id, id: named.id };
}

/** A Do's fresh ask to let its still through, the still not taken at its branch head (AFK-5870), as `wait_for({ accepted, let_through })` leaves one. */
async function letThrough(b: Board) {
  const p = b.products[0];
  const repoName = `app-${b.step}`;
  await nameStill({ productId: p.id, todoId: p.hub.id, todoRef: p.hub.ref, repoName, line: "the board, empty", check: "e2e", test: { file: "e2e/board.spec.ts", name: "the board, empty" }, attachment: "still", sessionId: null });
  const queued = (await queueStill({ todoId: p.hub.id, repoName, branch: "board", sha: "b".repeat(40) }))!;
  await startTakingQueued(queued.id);
  await endStill(queued.id, { state: "failed", error: "[afk] its still never reached the hub" });
  await askLetThrough({ todoId: p.hub.id, kind: "still", journeyId: null, line: queued.id, repoName, sha: "b".repeat(40), words: "Nothing came back from the cell.", sessionId: null });
  const ask = (await letThroughsOf([p.hub.id])).find((l) => l.line === queued.id)!;
  return { pid: p.id, id: ask.id };
}

/** The product manager's and the other roles' presses (AFK-3676): the stage, the role pages and the Inbox's panes. */
export const ROLE_ACTIONS: Record<string, ActionBudget> = {
  // Start the kick-off (RoleTab, the Inbox): opens a deck nobody has moved on, and wakes nobody.
  "POST /api/products/[id]/sittings": { status: 201, arrange: inSitting(() => undefined) },
  // The stage's Accept on a journey slide, which wakes the product manager to hear it.
  "POST /api/products/[id]/sittings/answer": { arrange: inSitting((s) => ({ slide: s.journey.id, outcome: "accepted" })) },
  // End on the stage with no product manager live: holds the deck.
  "POST /api/products/[id]/sittings/end": { arrange: inSitting(() => undefined) },
  "POST /api/products/[id]/sittings/feedback": { arrange: inSitting(() => ({ line: "The demo ran long." })) },
  // Finish on the last slide, a note: noted, and the end told to the product manager it wakes.
  "POST /api/products/[id]/sittings/finish": { arrange: inSitting((s) => ({ slide: s.note.id })) },
  // The stage's message box, with no product manager live, which wakes one.
  "POST /api/products/[id]/sittings/message": { arrange: inSitting(() => ({ text: "Where are we?" })) },
  "POST /api/products/[id]/sittings/place": { arrange: inSitting((s) => ({ slide: s.note.id })) },
  // Hold a kick-off: the deck before it held and nobody live, so it wakes the product manager and starts a deck.
  "POST /api/products/[id]/kick-offs": {
    status: 201,
    arrange: async (b) => {
      const pid = b.products[0].id;
      await endRole(pid, "product_manager");
      await holdCurrentDeck(pid);
      return { params: { id: pid }, headers: person(b) };
    },
  },
  // Run now on the UX manager's page: wakes it, none live.
  "POST /api/products/[id]/pass-schedule": {
    arrange: async (b) => {
      const pid = b.products[0].id;
      await endRole(pid, "ux_manager");
      return { params: { id: pid }, body: { pass: "ux" }, headers: person(b) };
    },
  },
  // Place in this order: files the milestone it adds with its journey, puts the listed epic into it, places it, and settles the list.
  "POST /api/products/[id]/place-next/[placeNextId]/answer#placed": {
    arrange: async (b) => {
      const { pid, id } = await placeNext(b);
      return { params: { id: pid, placeNextId: id }, body: { outcome: "placed" }, headers: person(b) };
    },
  },
  // Redirect: the words to the product manager, which it wakes.
  "POST /api/products/[id]/place-next/[placeNextId]/answer#redirected": {
    arrange: async (b) => {
      const { pid, id } = await placeNext(b);
      return { params: { id: pid, placeNextId: id }, body: { outcome: "redirected", note: "Put the epic last." }, headers: person(b) };
    },
  },
  "POST /api/products/[id]/proposals/[proposalId]/answer#accepted": {
    arrange: async (b) => {
      const { pid, id } = await proposal(b);
      return { params: { id: pid, proposalId: id }, body: { outcome: "accepted" }, headers: person(b) };
    },
  },
  "POST /api/products/[id]/proposals/[proposalId]/answer#redirected": {
    arrange: async (b) => {
      const { pid, id } = await proposal(b);
      return { params: { id: pid, proposalId: id }, body: { outcome: "redirected", note: "Smaller, please." }, headers: person(b) };
    },
  },
  "POST /api/products/[id]/proposals/[proposalId]/messages": {
    arrange: async (b) => {
      const { pid, id } = await proposal(b);
      return { params: { id: pid, proposalId: id }, body: { body: "Why this first?" }, headers: person(b) };
    },
  },
  "POST /api/products/[id]/journeys/[ref]/accept": {
    arrange: async (b) => {
      const j = await journey(b);
      return { params: { id: j.pid, ref: j.ref }, body: { recording: j.recording }, headers: person(b) };
    },
  },
  // Redirect at a step, told to the product manager it wakes.
  "POST /api/products/[id]/journeys/[ref]/redirect": {
    arrange: async (b) => {
      const j = await journey(b);
      return { params: { id: j.pid, ref: j.ref }, body: { recording: j.recording, step: 2, words: "It files nothing." }, headers: person(b) };
    },
  },
  // Redirect on a product with no product manager, which starts an exploration.
  "POST /api/products/[id]/journeys/[ref]/redirect#exploration": {
    arrange: async (b) => {
      const j = await journey(b, 1);
      return { params: { id: j.pid, ref: j.ref }, body: { recording: j.recording, step: 2, words: "It files nothing." }, headers: person(b) };
    },
  },
  "POST /api/products/[id]/journeys/[ref]/retire": {
    arrange: async (b) => {
      const pid = b.products[0].id;
      const made = await addJourney({ productId: pid, title: `Retired ${b.step}`, roles: ["Admin"], why: "It gates nothing now." });
      return { params: { id: pid, ref: made.ref }, headers: person(b) };
    },
  },
  "POST /api/products/[id]/stills/[stillId]/accept": {
    arrange: async (b) => {
      const s = await still(b);
      return { params: { id: s.pid, stillId: s.id }, body: {}, headers: person(b) };
    },
  },
  // Redirect, told to the product manager it wakes.
  "POST /api/products/[id]/stills/[stillId]/redirect": {
    arrange: async (b) => {
      const s = await still(b);
      return { params: { id: s.pid, stillId: s.id }, body: { words: "The board is empty." }, headers: person(b) };
    },
  },
  // Redirect on a product with no product manager, which starts an exploration.
  "POST /api/products/[id]/stills/[stillId]/redirect#exploration": {
    arrange: async (b) => {
      const s = await still(b, 1);
      return { params: { id: s.pid, stillId: s.id }, body: { words: "The board is empty." }, headers: person(b) };
    },
  },
  // Let through a Do's failed still, which the landing records (AFK-5870).
  "POST /api/products/[id]/let-throughs/[letThroughId]": {
    arrange: async (b) => {
      const l = await letThrough(b);
      return { params: { id: l.pid, letThroughId: l.id }, body: { answer: "let_through", words: "The cell lost it." }, headers: person(b) };
    },
  },
  // Redirect it to its Do, which nobody is live on, so the words go onto the todo's body.
  "POST /api/products/[id]/let-throughs/[letThroughId]#sent_back": {
    arrange: async (b) => {
      const l = await letThrough(b);
      return { params: { id: l.pid, letThroughId: l.id }, body: { answer: "sent_back", words: "The branch broke it." }, headers: person(b) };
    },
  },
};
