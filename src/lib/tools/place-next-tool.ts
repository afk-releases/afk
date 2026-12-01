import { z } from "zod";
import { currentPlaceNext, preparePlaceNext, settlePlaceNext } from "../store/bound/place-next";
import { setProposalPlace } from "../store/bound/proposals";
import { placeNextRows } from "../place-next";
import { sameTitle } from "../place-next-milestones";
import { runOutOf } from "../order-horizon";
import { normalizeRef } from "../refs";
import { readOrders } from "../order-read";
import { isMilestone, type ProductOrder } from "../order";
import { SLIDE_LINE_MAX, SLIDE_TITLE_MAX } from "../domain/demo-deck";
import type { PlaceNext, PlaceNextMilestone } from "../domain/activity";
import { guardedText } from "./catalogue";
import { openMilestoneOn, rowsOf, type RowInput } from "./place-next-rows";
import { SLIDE_JOURNEY, slideJourneysOf } from "./slide-journey-input";

/**
 * `place_next` (AFK-1952), the product manager's tool for What to place
 * next, reshaped by AFK-12526 (P5 of AFK-12504's plan): each row names its
 * milestone by the ref of an open Plan milestone on the product, or as one
 * the item adds, never free text; the item carries the milestones it adds
 * or changes, each with its title, what it delivers, its done-when and its
 * journeys in a roadmap slide's shape, which a person's Place in this order
 * applies from the stored item. It adds only the milestones its rows name,
 * and changes one only once the person has redirected the item. No drawing
 * of the roadmap is taken: the pane shows the milestones list instead.
 */

/** A milestone the item adds, or changes by ref. */
export const PLACE_NEXT_MILESTONE = z.object({
  ref: z.string().trim().min(1).optional().describe("An open milestone of this product that it changes, by ref; omit for one it adds"),
  title: guardedText("title", SLIDE_TITLE_MAX).describe("The milestone's name alone, never with \"Milestone:\" before it"),
  delivers: guardedText("delivers", SLIDE_LINE_MAX).describe("What it delivers and why it sits where it does in the roadmap, for someone arriving cold"),
  done_when: z.array(z.string().trim().min(1).max(400)).min(1).max(20).describe("Its done-when, one criterion each, checkable on what is live"),
  journeys: z.array(SLIDE_JOURNEY).optional().describe("Every journey it brings, new or an existing one by ref, as a roadmap slide takes them"),
  roadmap_position: z.number().int().min(1).max(1000).optional().describe("Its place in the roadmap's order, 1 first"),
});

type MilestoneInput = z.infer<typeof PLACE_NEXT_MILESTONE>;

/** A milestone the item changes, by ref: an open milestone of this product. Refused, naming it, otherwise. */
async function changedMilestone(productId: string, ref: string): Promise<{ id: string; ref: string }> {
  const todo = await openMilestoneOn(productId, ref);
  if (!todo) throw new Error(`${ref} is no open milestone of this product: read_roadmap lists them, and one this item adds gives no ref`);
  return { id: todo.id, ref: todo.ref };
}

/** What a milestone the item adds or changes is checked against: those given before it, whether the person redirected the item, and the open milestones. */
interface MilestoneChecks {
  before: PlaceNextMilestone[];
  redirected: boolean;
  open: { title: string; ref: string }[];
}

/** Whether a milestone is given twice, by title or by ref. */
function givenTwice(m: MilestoneInput, before: readonly PlaceNextMilestone[]): boolean {
  const ref = m.ref ? normalizeRef(m.ref) : null;
  return before.some((o) => sameTitle(o.title, m.title) || (ref !== null && o.ref === ref));
}

/** The open milestone a milestone the item changes names, refused before the person's Redirect; null on one it adds. */
async function changedOf(productId: string, m: MilestoneInput, redirected: boolean): Promise<{ id: string; ref: string } | null> {
  if (!m.ref) return null;
  const changed = await changedMilestone(productId, m.ref);
  if (!redirected) throw new Error(`${changed.ref} can change here only after the user redirects this What to place next and their words change it: a whole roadmap's rethink is a kick-off's`);
  return changed;
}

/** One milestone the item adds or changes, checked. */
async function milestoneOf(productId: string, m: MilestoneInput, given: MilestoneChecks): Promise<PlaceNextMilestone> {
  if (givenTwice(m, given.before)) throw new Error(`milestone "${m.title}" is given twice`);
  const changed = await changedOf(productId, m, given.redirected);
  const same = changed ? null : given.open.find((t) => sameTitle(t.title, m.title));
  if (same) throw new Error(`"${m.title}" is on Plan already as ${same.ref}: name it by ref in the rows, and add no second one`);
  return {
    todoId: changed?.id ?? null,
    ref: changed?.ref ?? null,
    title: m.title,
    delivers: m.delivers,
    doneWhen: m.done_when,
    journeys: await slideJourneysOf(productId, m.journeys ?? []),
    roadmapPosition: m.roadmap_position ?? null,
  };
}

/**
 * The milestones the item adds or changes, checked: a changed one only once
 * the person redirected the item, each named once, and an added one under a
 * title no open milestone holds, so it is named by ref instead.
 */
async function milestonesOf(productId: string, given: MilestoneInput[], redirected: boolean, open: { title: string; ref: string }[]): Promise<PlaceNextMilestone[]> {
  const before: PlaceNextMilestone[] = [];
  for (const m of given) before.push(await milestoneOf(productId, m, { before, redirected, open }));
  return before;
}

/** The current state, as `place_next` with no rows returns it. */
async function stateOf(current: PlaceNext, order: ProductOrder | undefined): Promise<string> {
  return JSON.stringify({
    id: current.id,
    state: current.state,
    version: current.version,
    runOutAt: current.runOutAt,
    redirects: current.redirects.map((r) => ({ version: r.version, said: r.note, at: r.at })),
    rows: (await placeNextRows(current, order)).map((r) => ({
      position: r.position,
      ...(r.epic ? { epic: r.epic.ref, title: r.epic.title } : {}),
      ...(r.proposal ? { proposal: r.proposal.id, title: r.proposal.title, proposalState: r.proposal.state } : {}),
      milestone: r.milestone,
      ...(r.addsMilestone ? { addsMilestone: true } : {}),
      line: r.line,
      status: r.status,
    })),
    milestones: current.milestones.map((m) => ({ ...(m.ref ? { ref: m.ref } : { adds: true }), title: m.title, delivers: m.delivers, doneWhen: m.doneWhen, journeys: m.journeys })),
  });
}

/**
 * `design`, which the release before took: still in the input, so a session
 * that loaded that shape before an install calls the new server, and
 * refused with the reason, since no drawing of the roadmap is made now.
 */
export const PLACE_NEXT_DESIGN = z.string().optional().describe("Taken no more: the roadmap is not drawn, and What to place next shows the milestones list");

/** `place_next`'s input. */
interface PlaceNextInput {
  rows?: RowInput[];
  milestones?: MilestoneInput[];
  withdraw?: string;
  design?: string;
}

/** Refused before anything is read: a drawing, and milestones with no rows. */
function refusedInput({ rows, milestones, withdraw, design }: PlaceNextInput): string | null {
  if (design !== undefined) return "place_next takes no design: the roadmap is no longer drawn, and What to place next shows the roadmap's milestones list, so call it again without one";
  if (withdraw && rows) return "withdraw takes nothing else";
  if (withdraw && milestones) return "withdraw takes nothing else";
  if (milestones && !rows) return "milestones come with rows: name the rows that need them";
  return null;
}

/** Prepare the item asked for: its milestones and rows checked, stored, and each proposal row put at its place. */
async function prepare(productId: string, sessionId: string, current: PlaceNext, input: { rows: RowInput[]; milestones: MilestoneInput[] }): Promise<string> {
  const orders = await readOrders();
  const order = orders.byProduct.get(productId);
  const open = [...orders.todos.values()].filter((t) => t.productId === productId && isMilestone(t)).map((t) => ({ title: t.title, ref: t.ref }));
  const stored = await milestonesOf(productId, input.milestones, current.redirects.length > 0, open);
  const list = await rowsOf(productId, input.rows, order, stored);
  const runOut = order ? await runOutOf(order, orders) : null;
  const prepared = await preparePlaceNext(current.id, { rows: list, milestones: stored, runOutAt: runOut?.at ?? current.runOutAt, perDay: runOut?.perDay ?? current.perDay, sessionId });
  if (!prepared) throw new Error("it was settled while you prepared it");
  // Each proposal's place in the order (AFK-1951's place_position): after what is placed now, at its row.
  const placedNow = order?.rows.filter((r) => r.state === "placed").length ?? 0;
  for (const [i, row] of list.entries()) if (row.proposalId) await setProposalPlace(row.proposalId, placedNow + i + 1);
  return JSON.stringify({ id: prepared.id, version: prepared.version, inbox: `place_next:${prepared.id}`, milestones: stored.length });
}

/** `place_next`'s call: the state with no rows, a withdrawal, or the item prepared. */
export async function placeNextCall(productId: string, sessionId: string, input: PlaceNextInput): Promise<string> {
  const refused = refusedInput(input);
  if (refused) throw new Error(refused);
  const current = await currentPlaceNext(productId);
  if (!input.rows && !input.withdraw) return current ? await stateOf(current, (await readOrders()).byProduct.get(productId)) : JSON.stringify({ state: "none" });
  if (!current) {
    throw new Error("no What to place next is asked for on this product: the platform asks for one when placed work is about to run out, and a Redirect on one has you prepare it again");
  }
  if (!input.withdraw) return await prepare(productId, sessionId, current, { rows: input.rows!, milestones: input.milestones ?? [] });
  await settlePlaceNext(current.id, "withdrawn", { note: input.withdraw });
  return JSON.stringify({ id: current.id, state: "withdrawn" });
}
