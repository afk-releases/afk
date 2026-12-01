import { byPersonIf } from "./domain/todos";
import { actorFrom } from "@/lib/actor";
import { NextResponse } from "next/server";
import { sightFrom } from "./sight-header";
import { clearStartFailure, getProduct, getTodo, listProductNames } from "./store/bound/products";
import { placeRow, setRowIced, setUpkeepShare, unplaceRow } from "./store/bound/roadmap";
import { datedMilestones, rememberedMilestones, standingAsSeen } from "./milestones";
import { readOrders } from "./order-read";
import { DROPPED_ANSWER, DROPPED_INIT, freshenSchedule, keptSchedule, orDropped, scheduleAfterWrite, wantTried } from "./schedule-kept";
import { personFrom } from "./sign-in";
import { noteSettingWrite } from "./people";
import { bringByPerson, bringNeedsAlong } from "./place";
import { readRoute } from "./read-memo";
import { unhiddenKey } from "./ref-sight";
import type { Sight } from "./sight";
import { readPlan } from "./plan-read";
import { foldedPlan, isPlanWaiting, leanPlan, type WholePlanPayload } from "./plan-rows";
import { freshenPlan, keptPlanRead, planAfterWrite, planCaughtUp, planLook } from "./plan-kept";
import { nudgeTick } from "./ready-sweep";

type Params = { params: Promise<{ id: string }> };

/**
 * Plan's read and its moves at `/api/products/[id]/plan` (AFK-3592; the
 * Roadmap's before it, AFK-1185, P5 of epic AFK-1179's plan, whose route went
 * with AFK-3828), over the order's store as AFK-1184 left it (ADR 0084).
 *
 * GET is the page: the product's rows, their bars at last week's rate — or
 * at `?pace=`, dollars a day — and upkeep (`readPlan`). At its own pace
 * it is the reading kept for the product (`plan-kept.ts`, AFK-1832),
 * which an unstarted todo's journey reads too, sent with `readAt`, when it
 * was worked out, so one kept past a failed refresh says its age
 * (AFK-4090); a tried pace works its own.
 * `?milestones` is the milestones, dated at the same pace, which a
 * milestone's page reads (AFK-3146). `rows=lean`, on a GET or a POST, gives
 * each fold its count in place of its done todos (AFK-3814), which
 * `plan/done` sends as the fold opens. `rows=folded`, which the page and Up
 * next ask for, sends no row's or upkeep's open todos either (AFK-4525):
 * `plan/todos` sends a row's as it unfolds. `?fresh`, which a press on one
 * of Plan's todos sends once its write has answered, waits for the kept
 * reading to read every write before it (`planCaughtUp`, AFK-5854), so the
 * press's word holds until the page can draw its change. `?reading=say`
 * (`PLAN_SAYS_READING`), which the page and Up next send, asks for a look
 * with nothing kept, as after a boot, to be answered within
 * `PLAN_COLD_WAIT_MS` (AFK-8781): that the plan is still being read, or
 * that its cold read failed and when afk reads it again (`PlanWaiting`). A
 * look without it waits for the reading, since a tab on the release before
 * reads every 200 as the page.
 *
 * POST is one move, by a person's hand. Each takes a key, or a list of
 * them for a selection (AFK-1510), which moves as a block in the order given:
 * - `{ place: key[], before?: key | "top" }` puts rows in the hand order just
 *   ahead of `before`, ahead of every other placed row with `"top"`, or at
 *   the end — a held row is placed, a placed one moves. An addition joins
 *   its epic instead. A held row placed brings its todos' outside needs'
 *   rows in just ahead of it (AFK-1375).
 * - `{ unplace: key[] }` takes rows out of the order, back to Not placed yet.
 * - `{ ice: key[], on: boolean }` ices rows, or thaws them back where they were.
 * - `{ share: n }` sets upkeep's share of the line, a whole percent.
 *
 * Every key must name one of the product's rows as the order reads them now,
 * so a stale page moves nothing it can't see, and every one is checked before
 * any is written. A move ticks the sweep, so a free slot takes what was
 * placed at once — without waiting for it (AFK-1597): the answer is the
 * write and one read, begun after it and kept for every look
 * (`planAfterWrite`), and the live channel nudges the page when the sweep
 * starts something.
 */
export function planRoute(): {
  /** The reader's sight, which the route reads (`sightFrom`) and hands on, so its file says it cuts (AFK-2033). */
  GET: (req: Request, ctx: Params, sight: Sight) => Promise<Response>;
  POST: (req: Request, ctx: Params) => Promise<Response>;
} {
  const answer: Answer = (payload, req, extra = {}) =>
    payload ? NextResponse.json({ ...shaped(payload, req), ...extra }) : notFound();
  /**
   * The page at the product's own pace: the product's reading as it is kept
   * off the request path (`plan-kept.ts`, AFK-1832), the one an unstarted
   * todo's journey reads too, cut to the reader's sight as it was worked
   * out. Remembered per person until the reading moves.
   */
  const ownPaceGET = readRoute(
    async (req: Request, { params }: Params, sight: Sight) => {
      const id = (await params).id;
      const look = new URL(req.url).searchParams.get("reading") === "say" ? await planLook(id, sight) : await keptPlanRead(id, sight);
      if (isPlanWaiting(look)) return NextResponse.json(look);
      return answer(look.payload, req, { readAt: look.readAt });
    },
    { memo: true, perPerson: true },
  );
  return {
    GET: (req: Request, ctx: Params, sight: Sight) => planGET(req, ctx, sight, answer, ownPaceGET),
    POST: (req: Request, ctx: Params) => planPOST(req, ctx, answer),
  };
}

function notFound() {
  return NextResponse.json({ error: "not found" }, { status: 404 });
}

/**
 * A payload as the route answers it, with anything a move adds; a 404 where
 * there is none. Lean where the request asks for `rows=lean` (AFK-3814):
 * each fold's count in place of its done todos, which the fold's own GET
 * sends as it opens. Folded where it asks for `rows=folded` (AFK-4525): lean,
 * and no row's or upkeep's open todos, which `plan/todos` sends as a row
 * unfolds. A tab on a build before either asks for neither or for lean rows,
 * and is sent the shape it reads (rule 2.5).
 */
type Answer = (payload: WholePlanPayload | null, req: Request, extra?: object) => NextResponse;

function shaped(payload: WholePlanPayload, req: Request) {
  const rows = new URL(req.url).searchParams.get("rows");
  return rows === "folded" ? foldedPlan(payload) : rows === "lean" ? leanPlan(payload) : payload;
}

async function planGET(
  req: Request,
  { params }: Params,
  sight: Sight,
  answer: Answer,
  ownPaceGET: (req: Request, ctx: Params, sight: Sight) => Promise<Response>,
) {
  const { id } = await params;
  // `?milestones` is the strip alone (AFK-2676), which a milestone's page reads (AFK-3146), on the kept
  // schedule, freshened outside its memo (AFK-5094).
  if (new URL(req.url).searchParams.has("milestones")) {
    void freshenSchedule();
    return await milestonesGET(req, { params }, sight);
  }
  // `?pace=` draws it at a tried pace, dollars a day (P7's what-if), worked out for the asking.
  const tried = Number(new URL(req.url).searchParams.get("pace"));
  if (Number.isFinite(tried) && tried > 0) {
    // The viewer's latest tried pace, which a run of the product's no viewer wants any more stops for (AFK-11366).
    wantTried(id, personFrom(req) ?? "", tried);
    // Each reader is sent no other product's work by name (AFK-1131).
    const plan = await orDropped(readPlan(id, undefined, tried, sight));
    // A later pace tried, or one chosen, dropped this one (AFK-11366).
    if (plan === "dropped") return NextResponse.json(DROPPED_ANSWER, DROPPED_INIT);
    return answer(plan, req);
  }
  // Outside the memo, so a memoised answer never holds the page behind a write.
  if (new URL(req.url).searchParams.has("fresh")) await planCaughtUp(id, sight);
  else void freshenPlan(id, sight);
  return await ownPaceGET(req, { params }, sight);
}

/**
 * The strip alone (AFK-2752), for a milestone's page and a tab on the
 * release before AFK-3146: worked out once with everything in sight and
 * remembered for every tab until a table it read is written, then dated at
 * the product's own pace from the cells' schedule (AFK-3146) and cut to
 * what each reader may see. The cut reads a product id the answer keeps and
 * never sends, so it is cut here rather than by `readRoute`'s `sight`,
 * which sends a Mac's reader the answer whole. A tab already holding it is
 * sent a 304. `&standing=<ref>` adds one milestone's page rows, cut the
 * same way, from the same remembered answer.
 */
const milestonesGET = readRoute(async (req: Request, { params }: Params, sight: Sight) => {
  const { id } = await params;
  const kept = await rememberedMilestones(id);
  if (!kept) return NextResponse.json({ error: "not found" }, { status: 404 });
  // The kept schedule and the orders it came from, so a look waits for neither once one is kept (AFK-5094).
  const [{ orders, schedules, age }, names] = await Promise.all([keptSchedule(), listProductNames()]);
  // The product's own pace: the chosen one, else last week's rate, as the schedule reads it.
  const pace = orders.paces.get(id);
  const perDay = schedules.get(id)?.perDay ?? pace?.perDay ?? 0;
  const lines = datedMilestones(kept.milestones, schedules, perDay, sight, new Map(names.map((p) => [p.id, p.name])));
  // `&standing=<ref>` adds that milestone's *Where it stands* (AFK-2905), for its page.
  const standing = new URL(req.url).searchParams.get("standing");
  return NextResponse.json({
    milestones: lines,
    slug: kept.slug,
    // When the dates' schedule was worked out (AFK-5094): a milestone's page says its age once past `oldAt`.
    age,
    ...(standing !== null
      ? { standing: standingAsSeen(kept.milestones, lines, standing, sight, { perDay, chosen: pace?.chosen != null }) }
      : {}),
  });
});

async function planPOST(req: Request, { params }: Params, answer: Answer) {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  // Who moves the rows, as their todos' history records it (AFK-3142).
  const mover = byPersonIf(await actorFrom(req));

  if (body.share !== undefined) {
    const share = body.share;
    if (typeof share !== "number" || !Number.isInteger(share) || share < 0 || share > 100) {
      return NextResponse.json({ error: "share is a whole percent from 0 to 100" }, { status: 400 });
    }
    await setUpkeepShare(id, share);
    await noteSettingWrite(req, `product:${id}`, "product.upkeep-share", { share });
    return answerThenTick(answer(await afterWrite(id, req), req));
  }

  const given = body.place ?? body.unplace ?? body.ice;
  const sent = typeof given === "string" ? [given] : given;
  if (!Array.isArray(sent) || sent.length === 0 || !sent.every((k) => typeof k === "string")) {
    return NextResponse.json({ error: "name a row, or a list of them: place, unplace or ice, or a share" }, { status: 400 });
  }
  if (new Set(sent).size !== sent.length) return NextResponse.json({ error: "a row is named twice" }, { status: 400 });
  // Every key is checked before anything is written, so a list moves whole or not at all.
  const order = (await readOrders()).byProduct.get(id);
  // A row Plan named by an opaque key, on a product the reader can't see, is read back to the row it stands for (AFK-3785).
  const all = order?.rows.map((r) => r.key) ?? [];
  const keys = (sent as string[]).map((k) => unhiddenKey(k, all));
  const rows = keys.map((k) => order?.rows.find((r) => r.key === k));
  if (!order || rows.some((r) => !r)) return NextResponse.json({ error: "no such row in this Plan now" }, { status: 409 });
  const moving = rows as NonNullable<(typeof rows)[number]>[];

  if (body.place !== undefined) {
    const before = typeof body.before === "string" && body.before !== "top" ? (unhiddenKey(body.before, all) ?? body.before) : body.before;
    let spot: { before: string } | "end" = "end";
    if (before === "top") {
      // Ahead of the first placed row the list doesn't carry; the end where it carries them all.
      const first = order.rows.find((r) => r.state === "placed" && !keys.includes(r.key));
      if (first) spot = { before: first.key };
    } else if (before !== undefined && before !== null) {
      if (typeof before !== "string" || !order.rows.some((r) => r.key === before && r.state === "placed")) {
        return NextResponse.json({ error: "before names a row in your order" }, { status: 409 });
      }
      if (keys.includes(before) && keys.length > 1) return NextResponse.json({ error: "before is one of the rows moved" }, { status: 409 });
      if (before !== keys[0]) spot = { before };
    }
    if (moving.some((r) => r.state === "iced")) return NextResponse.json({ error: "thaw it first" }, { status: 409 });
    // Each ahead of the same row, or each at the end, in turn: the list keeps its order.
    for (const row of moving) {
      await placeRow(mover, id, row.key, spot);
      // A held row placed brings its todos' outside needs just ahead of it, as
      // Place does (AFK-1375); one that takes a decision refuses nothing.
      if (row.state === "held") await bringNeedsAlong(row.todos.map((t) => t.id), bringByPerson(sightFrom(req), mover));
      // A placing changes what a failed start's backoff was counting (AFK-548).
      for (const t of row.todos) await clearStartFailure(t.id);
    }
  } else if (body.unplace !== undefined) {
    for (const row of moving) await unplaceRow(mover, id, row.key);
  } else {
    if (typeof body.on !== "boolean") return NextResponse.json({ error: "on is true or false" }, { status: 400 });
    for (const row of moving) await setRowIced(mover, id, row.key, body.on);
  }
  return answerThenTick(answer(await afterWrite(id, req), req));
}

/** Plan after a move, and the kept schedule its toolbar's pace and milestones read, both begun after the write (AFK-5094). */
async function afterWrite(id: string, req: Request) {
  const payload = await planAfterWrite(id, sightFrom(req));
  await scheduleAfterWrite();
  return payload;
}

/** The answer, the sweep nudged once it is worked out, so the two never race for the store (AFK-3676). */
function answerThenTick(res: NextResponse) {
  nudgeTick();
  return res;
}
