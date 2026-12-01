import { z } from "zod";
import { getEpic } from "../store/bound/epics";
import { getTodo } from "../store/bound/products";
import { getProposal } from "../store/bound/proposals";
import { sameTitle } from "../place-next-milestones";
import { normalizeRef } from "../refs";
import { epicKey, isMilestone, type ProductOrder } from "../order";
import { SLIDE_LINE_MAX, SLIDE_TITLE_MAX } from "../domain/demo-deck";
import type { PlaceNextMilestone, PlaceNextRow } from "../domain/activity";
import { guardedText } from "./catalogue";

/*
 * `place_next`'s rows, checked (AFK-12526): each an unplaced epic or an open
 * proposal of this product, listed once, naming its milestone by an open
 * Plan milestone's ref or as one the item adds, never free text.
 */

/** One row of `place_next`'s input. */
export const PLACE_NEXT_ROW = z.object({
  epic: z.string().min(1).optional(),
  proposal: z.string().min(1).optional(),
  milestone: guardedText("milestone", SLIDE_TITLE_MAX).describe("The ref of an open milestone on this product, or the title of one this item adds in milestones"),
  line: guardedText("line", SLIDE_LINE_MAX),
});

export type RowInput = z.infer<typeof PLACE_NEXT_ROW>;

/** The open milestone of this product a ref names, or null. */
export async function openMilestoneOn(productId: string, ref: string): Promise<{ id: string; ref: string; title: string } | null> {
  const todo = await getTodo(normalizeRef(ref));
  if (todo?.productId !== productId) return null;
  return todo.state === "open" && isMilestone(todo) ? todo : null;
}

/** A row's milestone: an open milestone of this product by ref, or one the item adds by its title. Refused otherwise. */
async function rowMilestone(productId: string, named: string, added: PlaceNextMilestone[]): Promise<Pick<PlaceNextRow, "milestone" | "milestoneId" | "addsMilestone">> {
  const adds = added.find((m) => m.todoId === null && sameTitle(m.title, named));
  if (adds) return { milestone: adds.title, milestoneId: null, addsMilestone: true };
  const todo = await openMilestoneOn(productId, named);
  if (todo) return { milestone: todo.title, milestoneId: todo.id, addsMilestone: false };
  throw new Error(`milestone is the ref of an open milestone on this product, or the title of one this item adds in milestones: "${named}" is neither`);
}

/** A row's epic: on this product's order, not placed yet, not iced, and listed once. */
async function rowEpic(row: RowInput, order: ProductOrder | undefined, seen: Set<string>): Promise<string> {
  const e = await getEpic(row.epic!);
  if (!e) throw new Error(`no epic ${row.epic}`);
  const r = order?.rows.find((x) => x.key === epicKey(e.id));
  if (!r) throw new Error(`${e.ref} has no open work on this product, so there is nothing of it to place here`);
  if (r.state === "placed") throw new Error(`${e.ref} is already placed: list only what is to place next`);
  if (r.state === "iced") throw new Error(`the user iced ${e.ref}: thawing it is theirs`);
  if (seen.has(e.id)) throw new Error(`${e.ref} is listed twice`);
  seen.add(e.id);
  return e.id;
}

/** A row's proposal: an open or accepted one of this product, listed once. */
async function rowProposal(productId: string, row: RowInput, seen: Set<string>): Promise<string> {
  const p = await getProposal(row.proposal!);
  if (!p || p.productId !== productId) throw new Error(`no proposal ${row.proposal} on this product`);
  if (p.state === "rejected" || p.state === "withdrawn") throw new Error(`proposal ${p.id} is ${p.state}: it takes no place`);
  if (seen.has(p.id)) throw new Error(`proposal ${p.id} is listed twice`);
  seen.add(p.id);
  return p.id;
}

/** The rows, checked, each naming its milestone; and every milestone the item adds named by a row. */
export async function rowsOf(productId: string, rows: RowInput[], order: ProductOrder | undefined, milestones: PlaceNextMilestone[]): Promise<PlaceNextRow[]> {
  const seen = new Set<string>();
  const list: PlaceNextRow[] = [];
  for (const row of rows) {
    if (!!row.epic === !!row.proposal) throw new Error("each row names exactly one of epic or proposal");
    const milestone = await rowMilestone(productId, row.milestone, milestones);
    const epicId = row.epic ? await rowEpic(row, order, seen) : null;
    const proposalId = row.proposal ? await rowProposal(productId, row, seen) : null;
    list.push({ epicId, proposalId, ...milestone, line: row.line });
  }
  const unnamed = milestones.find((m) => m.todoId === null && !list.some((r) => r.addsMilestone && r.milestone === m.title));
  if (unnamed) throw new Error(`"${unnamed.title}" is added, but no row names it: add only the milestones the rows need, and leave a whole roadmap's catch-up to a kick-off`);
  return list;
}

