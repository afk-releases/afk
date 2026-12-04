import { getDesign, getDesignVersion, latestDesignViews, listDesignStills, listDesignsFor } from "./store/bound/designs";
import { designPagePath, parseDesignLink, stillPath, type DesignCard } from "./design-ref";
import type { DesignMeta, DesignOwner, Manifest } from "./designs";
import { callerFor, placeOfRow, requireRead } from "./reach";
import type { DesignPin } from "./domain/cards";

export type { DesignCard };

/** The card for one design, at a version and on a board where named; null where there is no such design or version. */
export async function designCard(id: string, version?: number, board?: string): Promise<DesignCard | null> {
  const design = await getDesign(id);
  if (!design) return null;
  const v = await getDesignVersion(design.id, version);
  if (!v) return null;
  return cardOf(design, v.version, v.manifest, await listDesignStills(design.id, v.version), version, board);
}

/**
 * The cards for these designs at their latest versions, in the order asked,
 * in one read whatever their number (AFK-2118); a design with no version is
 * left out.
 */
export async function designCardsOf(ids: string[]): Promise<DesignCard[]> {
  const views = await latestDesignViews(ids);
  return ids.flatMap((id) => {
    const view = views.get(id);
    return view ? [cardOf(view.design, view.version, view.manifest, view.stills)] : [];
  });
}

/** A design's card, drawn from one of its versions and the boards that version has stills of: the one place a card is built. */
function cardOf(
  design: DesignMeta,
  shownVersion: number,
  manifest: Manifest,
  stillBoards: string[],
  version?: number,
  board?: string,
): DesignCard {
  const shown = manifest.boards.find((b) => b.file === board) ?? manifest.boards[0] ?? null;
  const stills = new Set(stillBoards);
  return {
    id: design.id,
    title: manifest.title,
    version: shownVersion,
    latest: design.latest,
    pinned: version !== undefined,
    board: shown ? { file: shown.file, title: shown.title, w: shown.w, h: shown.h } : null,
    boards: manifest.boards.length,
    still: shown && stills.has(shown.file) ? stillPath(design.id, shownVersion, shown.file) : null,
    // At the board only where one was asked for (AFK-11927): a card for
    // the design as a whole opens its page at the top.
    href: designPagePath(design.id, version, board && shown?.file === board ? board : undefined),
    updatedAt: design.updatedAt,
  };
}

/** Every design one owner holds, as cards, newest change first. */
export async function designCardsFor(owner: DesignOwner): Promise<DesignCard[]> {
  return await designCardsOf((await listDesignsFor(owner)).map((d) => d.id));
}

/**
 * A question's or a slide's `design` (AFK-848), pinned: a design id or a
 * `design:` link, at the version it names or else the latest, on the board
 * it names or else the first. Throws, naming what is wrong, where there is
 * no such design, version or board, so the session can fix the call, and
 * where `reader`, the session asking, does not reach the design (AFK-993).
 */
export async function pinDesign(ref: string, reader?: string | null): Promise<DesignPin> {
  const trimmed = ref.trim();
  const link = parseDesignLink(trimmed.startsWith("design:") ? trimmed : `design:${trimmed}`);
  if (!link) throw new Error(`design "${ref}" is not a design id or a design: link (design:<id>@<version>#<board file>)`);
  const design = await getDesign(link.id);
  if (!design) throw new Error(`there is no design ${link.id}`);
  // A card or a slide shows its still, so it is a read of the design (AFK-993).
  await requireRead(await callerFor(reader), await placeOfRow(design), { what: `Showed design "${design.title}"` }, design.id);
  const v = await getDesignVersion(design.id, link.version);
  if (!v) throw new Error(`design ${design.id} has no version ${link.version} — it is at ${design.latest}`);
  const boards = v.manifest.boards.map((b) => b.file);
  const board = link.board ?? boards[0];
  if (!board || !boards.includes(board)) {
    throw new Error(`version ${v.version} of design ${design.id} has no board ${link.board ?? ""} — its boards: ${boards.join(", ")}`);
  }
  return { id: design.id, version: v.version, board };
}
