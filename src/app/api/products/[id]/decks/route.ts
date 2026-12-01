import { NextResponse } from "next/server";
import { listAssetsFor } from "@/lib/store/bound/assets";
import { currentDeckForProduct, getDeck, getSlide, hasSatDeck, listDeckFeedback, deckSummariesFor, listSlidesForDeck } from "@/lib/store/bound/decks";
import { listDesignStills } from "@/lib/store/bound/designs";
import { getProduct } from "@/lib/store/bound/products";
import { liveRoles } from "@/lib/role-sessions";
import { type DemoSlide, type StagePayload, type StageSlide } from "@/lib/domain/demo-deck";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/** The demo cadence's two-hour lead floor (AFK-544), kept on the answer for a tab of the release before. */
const RETIRED_ASSEMBLY_LEAD_MS = 2 * 60 * 60 * 1000;

type Params = { params: Promise<{ id: string }> };

async function toStageSlide(slide: DemoSlide): Promise<StageSlide> {
  const still = (await listAssetsFor({ slideId: slide.id }))[0];
  const designStill = slide.design
    ? (await listDesignStills(slide.design.id, slide.design.version)).includes(slide.design.board)
    : false;
  return { ...slide, stillAssetId: still?.id ?? null, designStill, carriedFrom: await carriedFrom(slide), clipUrl: clipUrl(slide) };
}

/** Where the stage plays a slide's clip (AFK-518), versioned by when it was recorded; null with none kept. */
function clipUrl(slide: DemoSlide): string | null {
  if (!slide.clip || slide.clip.deletedAt) return null;
  return `/api/slides/${slide.id}/clip?v=${encodeURIComponent(slide.clip.recordedAt)}`;
}

/** The deck a carried slide was copied from, by its hour (AFK-447) — the one it came from directly, not the first. */
async function carriedFrom(slide: DemoSlide): Promise<StageSlide["carriedFrom"]> {
  if (!slide.carriedFromSlideId) return null;
  const origin = await getSlide(slide.carriedFromSlideId);
  const deck = origin ? await getDeck(origin.deckId) : null;
  return deck ? { at: deck.dueAt ?? deck.createdAt } : null;
}

/**
 * The stage's one read (AFK-379): this product's current deck, in full,
 * redrawn on every store write (adr/0032's write-seam nudge, via
 * `useDetail`), with what the user has said about its demo itself (AFK-410)
 * and the product manager live on it (AFK-521), whose transcript the stage
 * shows — and every earlier deck as a summary, for the place's past-decks
 * record, and whether a kick-off has been held (AFK-1955), which says
 * whether the page shows its Kick-off card. A slide held over for the next deck (AFK-458)
 * is not part of this deck's sitting, so the stage gets its count alone.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const current = await currentDeckForProduct(id);
  // Every earlier deck counted in one aggregate (AFK-724), not read slide by slide.
  // A current deck that is held, or failed with nobody in it, is history too
  // (AFK-1955): no kick-off is open, so it belongs with the past decks.
  const open = current && !current.heldAt && !(current.assemblyFailedAt && !current.joinedAt);
  const past = (await deckSummariesFor(id)).filter((d) => !open || d.id !== current?.id);
  const slides = current ? await listSlidesForDeck(current.id) : [];
  const payload: StagePayload = {
    current: current
      ? {
          ...current,
          slides: await Promise.all(slides.filter((s) => s.outcome !== "waiting").map(toStageSlide)),
          waiting: slides.filter((s) => s.outcome === "waiting").length,
        }
      : null,
    managerSessionId: (await liveRoles.liveProductManager(id))?.id ?? null,
    feedback: current ? await listDeckFeedback(current.id) : [],
    past,
    kickOffHeld: await hasSatDeck(id),
    // For the release before's tabs only (AFK-1955): its old floor, unread here.
    assemblyLeadMs: RETIRED_ASSEMBLY_LEAD_MS,
  };
  return NextResponse.json(payload);
}, { memo: true });
