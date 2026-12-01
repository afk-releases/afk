import { listOpenPlaceNextsIn, getPlaceNext } from "../store/bound/place-next";
import { listOpenProposalsIn, getProposal } from "../store/bound/proposals";
import { boardFormat } from "../board-calendar";
import { placeNextRedrawing, proposalAsksWhy } from "../domain/activity";
import type { InboxItem, InboxSettled, PlaceNext, Proposal } from "../domain/activity";
import type { Product } from "../domain/products";
import { fresh, roleFrom, type InboxReader } from "./shared";

/**
 * Each open proposal (AFK-1951): one item, keyed by the proposal and dated
 * by its newest version or reply, so it refreshes in place and is unread
 * again each time the product manager redraws it or answers in its pane.
 * One you redirected waits on the product manager's redraw, not on you, so
 * it leaves Needs you until the new version arrives. One rejected with no
 * words is back once the product manager asks why, until you answer.
 */
async function proposalItems(products: Product[]): Promise<InboxItem[]> {
  // A wordless Reject comes back only once the product manager has asked why.
  const open = (await listOpenProposalsIn(products.map((p) => p.id))).filter((p) =>
    p.state === "open" ? p.versions.at(-1)?.answer == null : proposalAsksWhy(p),
  );
  return open.flatMap((p) => {
    const product = products.find((x) => x.id === p.productId);
    return product ? [proposalItem(p, product)] : [];
  });
}

function proposalItem(p: Proposal, product: { id: string; name: string }): InboxItem {
  return {
    ...fresh(),
    key: `proposal:${p.id}`,
    kind: "proposal",
    ref: null,
    title: p.title,
    product: { id: product.id, name: product.name },
    client: null,
    from: roleFrom(product.name, p.fromJob),
    subject: p.title,
    snippet: p.line,
    at: p.updatedAt,
    proposal: { id: p.id, version: p.version, versions: p.versions.length, designId: p.designId, state: p.state, fromJob: p.fromJob },
  };
}

/** How a proposal was settled, as History says it. */
export function proposalSettled(p: Pick<Proposal, "state" | "settledAt" | "settledBy" | "settledNote" | "epicId">): InboxSettled {
  const by = p.settledBy ?? undefined;
  switch (p.state) {
    case "accepted":
      return { how: "Accepted", ...(by ? { by } : {}), at: p.settledAt, then: p.epicId ? ", filed and placed" : ", being filed" };
    case "rejected":
      return { how: "Rejected", ...(by ? { by } : {}), at: p.settledAt, then: p.settledNote ? `: ${p.settledNote}` : "" };
    case "withdrawn":
      return { how: "Withdrawn by the product manager", at: p.settledAt, then: p.settledNote ? `: ${p.settledNote}` : "" };
    default:
      return { how: "No longer open", at: null, then: "" };
  }
}

/**
 * Each What to place next (AFK-1952): one item, keyed by it and dated by its
 * newest preparation, so it refreshes in place, unread again, each time the
 * product manager prepares it. One you redirected waits on the product
 * manager's redraw, not on you, so it leaves Needs you until it comes back.
 */
async function placeNextItems(products: Product[]): Promise<InboxItem[]> {
  const open = (await listOpenPlaceNextsIn(products.map((p) => p.id))).filter((p) => !placeNextRedrawing(p));
  return open.flatMap((p) => {
    const product = products.find((x) => x.id === p.productId);
    return product ? [placeNextItem(p, product)] : [];
  });
}

/** "Placed work runs out around 4 Nov": the item's line, from the run-out it was prepared at. */
export function placeNextLine(runOutAt: string | null): string {
  return runOutAt ? `Placed work runs out around ${boardFormat(runOutAt, "d MMM")}` : "Placed work is about to run out";
}

function placeNextItem(p: PlaceNext, product: { id: string; name: string }): InboxItem {
  return {
    ...fresh(),
    key: `place_next:${p.id}`,
    kind: "place_next",
    ref: null,
    title: "What to place next",
    product: { id: product.id, name: product.name },
    client: null,
    from: roleFrom(product.name, "product_manager"),
    subject: "What to place next",
    snippet: placeNextLine(p.runOutAt),
    at: p.updatedAt,
    placeNext: { id: p.id, version: p.version, rows: p.rows.length, runOutAt: p.runOutAt, state: p.state },
  };
}

/** How a What to place next was settled, as History says it: what was placed, what waits on its proposal, and the redirects before it. */
export function placeNextSettled(p: Pick<PlaceNext, "state" | "settledAt" | "settledBy" | "settledNote" | "placed" | "waiting" | "redirects">): InboxSettled {
  const by = p.settledBy ?? undefined;
  const redirected = p.redirects.length === 0 ? "" : p.redirects.length === 1 ? ", after your redirect" : `, after ${p.redirects.length} redirects`;
  if (p.state === "placed") {
    const placed = p.placed.length > 0 ? `: ${p.placed.join(", ")}` : ": nothing new, all of it already placed or waiting";
    const waiting = p.waiting.length === 0 ? "" : `; ${p.waiting.length} ${p.waiting.length === 1 ? "is" : "are"} placed once you accept ${p.waiting.length === 1 ? "the proposal" : "the proposals"}`;
    return { how: "Placed in this order", ...(by ? { by } : {}), at: p.settledAt, then: `${placed}${waiting}${redirected}` };
  }
  if (p.state === "withdrawn") return { how: "Withdrawn by the product manager", at: p.settledAt, then: p.settledNote ? `: ${p.settledNote}` : "" };
  return { how: "No longer open", at: null, then: "" };
}

/** Open proposals (AFK-1951), and how each was settled. */
export const proposalReader: InboxReader = {
  open: (ctx) => proposalItems(ctx.products),
  settled: {
    key: "proposal",
    row: async (row, id, base, ctx) => {
      const p = await getProposal(id);
      const product = p ? ctx.productOf.get(p.productId) : undefined;
      if (!p || !product || p.state === "open") return null;
      return { ...base, ...proposalItem(p, product), unread: false, at: row.arrivedAt, settled: proposalSettled(p) };
    },
  },
};

/** What to place next (AFK-1952), and how it was settled. */
export const placeNextReader: InboxReader = {
  open: (ctx) => placeNextItems(ctx.products),
  settled: {
    key: "place_next",
    row: async (row, id, base, ctx) => {
      const p = await getPlaceNext(id);
      const product = p ? ctx.productOf.get(p.productId) : undefined;
      if (!p || !product || p.state === "open" || p.state === "preparing") return null;
      return { ...base, ...placeNextItem(p, product), unread: false, at: row.arrivedAt, settled: placeNextSettled(p) };
    },
  },
};
