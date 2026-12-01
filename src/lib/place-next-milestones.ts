import { BY_PLATFORM, type Todo } from "./domain/todos";
import type { Actor } from "./domain/jobs";
import type { SlideJourney } from "./domain/demo-deck";
import type { PlaceNext, PlaceNextApplied, PlaceNextHeld, PlaceNextMilestone } from "./domain/activity";
import { addPlaceNextJourneys, journeysOnProduct } from "./store/bound/journeys";
import { getTodo, setTodoAcceptance } from "./store/bound/products";
import { setMilestone, setRoadmapPosition } from "./store/bound/roadmap";
import { appendTodoBody, createTodoWith, updateTodo } from "./store/bound/todo-writes";
import { isMilestone } from "./order";
import type { Orders } from "./order-read";

/**
 * The milestones What to place next adds or changes, applied on a person's
 * Place in this order (AFK-12526, P5 of AFK-12504's plan). Read from the
 * item as the product manager prepared it, never from anything sent after:
 * each added milestone is filed, marked a milestone, with its body, its
 * criteria and its roadmap position, and each changed one rewritten; their
 * journeys are added and rewritten by the store's one writer of a slide's
 * journeys, recording the person's yes and the item. A milestone Plan
 * already holds under the same title, as a kick-off since may have filed, is
 * left out with a line, and so is a new journey whose title the product
 * already holds: the line names the one it holds instead.
 */


/** Titles compared as a person reads them: case and spacing aside. */
export function sameTitle(a: string, b: string): boolean {
  const norm = (t: string) => t.trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * What the press would leave out, read against Plan's open milestones and
 * the product's journeys as they stand: the line beside the press says it
 * before the person presses (AFK-12526, plan Verify F3). The journeys of a
 * milestone left out are left out with it.
 */
export function heldAlready(
  milestones: readonly PlaceNextMilestone[],
  open: readonly { title: string; ref: string }[],
  journeys: readonly { title: string; ref: string }[],
): PlaceNextHeld {
  const out: PlaceNextHeld = { milestones: [], journeys: [] };
  for (const m of milestones) {
    const same = m.todoId === null ? open.find((t) => sameTitle(t.title, m.title)) : undefined;
    if (same) {
      out.milestones.push({ title: m.title, ref: same.ref });
      continue;
    }
    for (const j of m.journeys) {
      const held = j.ref ? undefined : journeys.find((h) => sameTitle(h.title, j.title));
      if (held) out.journeys.push({ title: j.title, ref: held.ref });
    }
  }
  return out;
}

/** The body an added milestone is filed with: what it delivers, then what its own Do does, as the close's filing says it. */
export function addedMilestoneBody(m: Pick<PlaceNextMilestone, "delivers">, by: Actor | null): string {
  const who = by?.name ? `${by.name}'s` : "a person's";
  return [
    m.delivers.trim(),
    `Added from What to place next on ${who} Place in this order. Once its work is done, its Do walks its done-when and its journeys on what is live and puts each to the person.`,
  ].join("\n\n");
}

/**
 * A milestone's criteria: its done-when, numbered, and a `Journey:` line
 * naming by ref every journey its part names once the press is done, or
 * saying in prose what its Do walks where it names none.
 */
export function milestoneCriteria(doneWhen: readonly string[], journeyRefs: readonly string[]): string {
  const lines = doneWhen.map((l, i) => `${i + 1}. ${l.trim()}`);
  const journey =
    journeyRefs.length > 0
      ? `Journey: ${journeyRefs.join(", ")}`
      : "Journey: none yet; its Do walks the done-when above on what is live, and any journey it gains comes at a kick-off or on What to place next.";
  return [...lines, journey].join("\n");
}

/** What applying the item's milestones works from and writes to: the item, the person, the journeys the product holds, and the account. */
interface Applying {
  p: PlaceNext;
  by: Actor | null;
  /** The product's journeys by ref and title, those added here joining as they are. */
  held: { ref: string; title: string }[];
  applied: PlaceNextApplied;
}

/** The journeys of one milestone written, leaving out a new one whose title the product holds: the refs its line names, in the part's order. */
async function writeJourneys(at: Applying, journeys: readonly SlideJourney[]): Promise<string[]> {
  const kept: SlideJourney[] = [];
  const refs: (string | null)[] = [];
  for (const j of journeys) {
    const same = j.ref ? null : at.held.find((h) => sameTitle(h.title, j.title));
    if (same) at.applied.leftOut.push(`The journey "${j.title}" is on Journeys already as ${same.ref}, so it is named, not added again.`);
    else kept.push(j);
    refs.push(same?.ref ?? j.ref ?? null);
  }
  const { p, by } = at;
  const written = await addPlaceNextJourneys({ placeNextId: p.id, productId: p.productId, creator: p.creatorSessionId }, kept, by ? { id: by.id, name: by.name } : null);
  at.applied.journeysAdded.push(...written.added.map((j) => j.ref));
  at.applied.journeysRewritten.push(...written.rewritten.map((j) => j.ref));
  at.held.push(...written.added.map((j) => ({ ref: j.ref, title: j.title })));
  // The added ones come back in the part's order, filling the places left for them.
  const added = written.added.map((j) => j.ref);
  return refs.map((r) => r ?? added.shift()!).filter(Boolean);
}

/** File one added milestone, marked a milestone in the filing itself. */
async function fileMilestone(p: PlaceNext, m: PlaceNextMilestone, refs: string[], by: Actor | null): Promise<Todo> {
  const { todo } = await createTodoWith(
    [p.productId, m.title, { creator: "agent", sessionId: p.creatorSessionId }, addedMilestoneBody(m, by)],
    async (t) => await setMilestone(BY_PLATFORM, t.id, true),
  );
  await setTodoAcceptance(BY_PLATFORM, todo.id, milestoneCriteria(m.doneWhen, refs));
  if (m.roadmapPosition !== null) await setRoadmapPosition(todo.id, m.roadmapPosition);
  return todo;
}

/** Rewrite one changed milestone: its title, a dated line on what it now delivers, its criteria, and its roadmap position. */
async function rewriteMilestone(m: PlaceNextMilestone, refs: string[], by: Actor | null): Promise<void> {
  const id = m.todoId!;
  await updateTodo(BY_PLATFORM, id, { title: m.title });
  const day = new Date().toISOString().slice(0, 10);
  await appendTodoBody(BY_PLATFORM, id, `Changed from What to place next on ${day}, on ${by?.name ? `${by.name}'s` : "a person's"} Place in this order: ${m.delivers.trim()}`);
  await setTodoAcceptance(BY_PLATFORM, id, milestoneCriteria(m.doneWhen, refs));
  if (m.roadmapPosition !== null) await setRoadmapPosition(id, m.roadmapPosition);
}

/** Whether a todo is an open milestone: one a changed milestone can still rewrite. */
function openMilestone(todo: Todo | null): todo is Todo {
  return todo?.state === "open" && isMilestone(todo);
}

/** One added milestone: left out, with a line, where Plan holds one of its title, its work going there; else filed with its journeys. */
async function addMilestone(at: Applying, m: PlaceNextMilestone, open: readonly { id: string; ref: string; title: string }[]): Promise<void> {
  const same = open.find((t) => sameTitle(t.title, m.title));
  if (same) {
    at.applied.leftOut.push(`The milestone "${m.title}" is on Plan already as ${same.ref}, so it is not added again, and its work goes into ${same.ref}.`);
    at.applied.milestoneOf[m.title] = same.id;
    return;
  }
  const todo = await fileMilestone(at.p, m, await writeJourneys(at, m.journeys), at.by);
  at.applied.milestoneOf[m.title] = todo.id;
  at.applied.milestones.push({ ref: todo.ref, title: m.title, added: true });
}

/** One changed milestone: left out, with a line, where it is no longer an open milestone; else rewritten with its journeys. */
async function changeMilestone(at: Applying, m: PlaceNextMilestone): Promise<void> {
  const now = await getTodo(m.todoId!);
  if (!openMilestone(now)) {
    at.applied.leftOut.push(`${m.ref} is no longer an open milestone, so it is not changed.`);
    return;
  }
  await rewriteMilestone(m, await writeJourneys(at, m.journeys), at.by);
  at.applied.milestones.push({ ref: now.ref, title: m.title, added: false });
}

/** Apply every milestone the item adds or changes, in its order. */
export async function applyMilestones(p: PlaceNext, orders: Orders, by: Actor | null): Promise<PlaceNextApplied> {
  const applied: PlaceNextApplied = { milestones: [], journeysAdded: [], journeysRewritten: [], leftOut: [], milestoneOf: {} };
  const open = [...orders.todos.values()].filter((t) => t.productId === p.productId && isMilestone(t));
  const held = p.milestones.some((m) => m.journeys.length > 0)
    ? (await journeysOnProduct(p.productId)).filter((j) => j.state !== "retired").map((j) => ({ ref: j.ref, title: j.title }))
    : [];
  const at: Applying = { p, by, held, applied };
  for (const m of p.milestones) {
    if (m.todoId === null) await addMilestone(at, m, open);
    else await changeMilestone(at, m);
  }
  return applied;
}
