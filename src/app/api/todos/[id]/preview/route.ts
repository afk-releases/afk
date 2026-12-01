import { NextResponse } from "next/server";
import { sharedOrders } from "@/lib/order-read";
import { upNextRefsOf } from "@/lib/up-next";
import { isPassJob } from "@/lib/job-profiles";
import { getClient } from "@/lib/store/bound/clients";
import { epicsCreatedBy, getEpicWithMembers } from "@/lib/store/bound/epics";
import { getJourney } from "@/lib/store/bound/journeys";
import { getProduct, getTodo, todosFiledBy } from "@/lib/store/bound/products";
import { getSessionByRef, listSessionsFor } from "@/lib/store/bound/sessions";
import { liveStatus } from "@/lib/live-status";
import { standingFactsFor } from "@/lib/standing-read";
import { todoPlace } from "@/lib/standing";
import { epicProgress, placingOfTodo, sessionsNamed, todoEpicFor, todoSessionsFor, trustWordsFor } from "@/lib/todo-maps";
import { isRoleJob } from "@/lib/domain/sessions";
import type { EpicPreview, ExplorationPreview, JourneyPreview, TodoPreview } from "@/lib/domain/journeys";
import type { HarnessSession } from "@/lib/domain/sessions";
import type { AmendedDocument } from "@/lib/domain/amendments";
import type { Todo, TodoPlace } from "@/lib/domain/todos";
import type { EpicWithMembers } from "@/lib/store/epics";
import { readRoute } from "@/lib/read-memo";
import { seesProduct, type Sight } from "@/lib/sight";
import { sessionFor } from "@/lib/ref-sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One ref, as a hover over it needs it — a todo, an epic (AFK-205), a
 * journey (AFK-1850), or a session with a ref: the exploration that drew one
 * (AFK-174), a pass or a manager's (AFK-1825). `names` tells them apart.
 *
 * Takes a ref or an id, like every other route under /api/todos — the prose
 * auto-linker only ever has a ref, and `getTodo` resolves either. A ref no
 * todo carries is asked of the epics, the journeys and then the sessions,
 * since the counter is shared.
 *
 * The live half comes from `todoSessionsFor`, the same assembly the board is
 * drawn from, rather than a second read of the manager: the card wears the
 * row's own marks, and two answers to "is a session on this?" would be one of
 * them going stale.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) {
    const epic = await getEpicWithMembers(id);
    if (epic) return NextResponse.json(await epicPreview(epic));
    const journey = await getJourney(id);
    if (journey) {
      const preview: JourneyPreview = {
        names: "journey",
        ref: journey.ref,
        title: journey.title,
        state: journey.state,
        roles: journey.roles,
        productId: journey.productId,
        productName: (await getProduct(journey.productId))?.name ?? "",
      };
      return NextResponse.json(preview);
    }
    const session = await getSessionByRef(id);
    if (session) return NextResponse.json(await explorationPreview(session));
    // A ref can name nothing at all — prose auto-links any ref with a known
    // prefix without checking. That is the card's `no such ref`, which is the
    // answer it was worth opening for.
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const sessions = await listSessionsFor("todo", todo.id);
  const live = (await todoSessionsFor([todo], sessions))[todo.ref] ?? null;
  // A trust todo's amended document; nothing is read for any other todo.
  const trust = (await trustWordsFor([todo]))[todo.ref];
  const preview: TodoPreview = {
    names: "todo",
    ref: todo.ref,
    title: todo.title,
    state: todo.state,
    outcome: todo.outcome,
    kind: todo.kind,
    hold: todo.hold,
    milestone: todo.milestoneAt !== null,
    ...(todo.issue?.restricted ? { restricted: true } : {}),
    ...(todo.hold === "ask" && todo.clickOp ? { clickOp: true } : {}),
    // A trust todo's amended document, for its icon's word (AFK-11181).
    ...trust,
    // Its incident line, for the badge (AFK-4028); the card draws it only while open.
    incident: todo.incident,
    productId: todo.productId,
    // A todo whose product has been deleted out from under it still has a
    // title worth showing; it simply names no board.
    productName: (await getProduct(todo.productId))?.name ?? "",
    session: live && { status: live.status, mode: live.mode, rest: live.rest ?? null, asks: live.asks },
    // The epic it is in, for its pill (AFK-208) — the board's own assembly,
    // so the card and the row cannot disagree about which epic that is.
    epic: (await todoEpicFor([todo]))[todo.ref] ?? null,
    // Where it is (AFK-563): its standing, from the same live summary and
    // every fact the board reads (AFK-2011) — so the card's word is the
    // Activity card's own.
    place: await withAmends(todo, trust, todoPlace(todo, (await standingFactsFor([todo], { live: live ? { [todo.ref]: live } : {} })).get(todo.id)!)),
    // An open milestone's place on Plan, for the card's fourth line (AFK-3455).
    ...(todo.milestoneAt !== null && todo.state === "open" ? { planPlace: await planPlaceOf(todo) } : {}),
  };
  return NextResponse.json(preview);
}, { sight: previewFor });

/** A trust todo's place names the document its amendment edits (AFK-2064), so its badge can; a queued one, whether it is Up next. */
async function withAmends(todo: Todo, trust: { amends: AmendedDocument; agreement?: true } | undefined, place: TodoPlace | null): Promise<TodoPlace | null> {
  // A placed todo yet to start reads Up next while it is in its product's (AFK-3593), from the orders the standing read.
  if (place?.on === "ready") return (await upNextRefsOf(await sharedOrders(), todo.productId)).has(todo.ref) ? { on: "ready", upNext: true } : place;
  if (place?.on !== "trust") return place;
  // The Working agreement's words where its amendment edits one (AFK-11833), as the ref icon's.
  return trust ? { ...place, ...trust } : place;
}

/** A milestone's place among its Plan's placed rows, from 1; null where its row isn't placed. */
async function planPlaceOf(todo: Todo): Promise<number | null> {
  const row = (await placingOfTodo(todo)).row;
  return row?.state === "placed" ? row.place : null;
}

/**
 * A todo's card names no epic homed on a product the reader can't see
 * (AFK-1131), and an epic's names no drawer at a scope the reader can't see.
 */
function previewFor(preview: TodoPreview | EpicPreview | ExplorationPreview | JourneyPreview, sight: Sight) {
  if (preview.names === "epic" && preview.drawer) {
    const drawer = sessionFor(preview.drawer, sight);
    return drawer.hidden ? { ...preview, drawer: null } : preview;
  }
  if (preview.names !== "todo" || !preview.epic || seesProduct(sight, preview.epic.productId)) return preview;
  return { ...preview, epic: null, epicHidden: true as const };
}

/**
 * An epic's card: its pill, heading and home, and its progress and the
 * sessions that drew it counted now (AFK-1318) — an epic owns no documents.
 */
async function epicPreview({ epic, members }: EpicWithMembers): Promise<EpicPreview> {
  const drawers = [...new Set(members.flatMap((t) => (t.creatorSessionId ? [t.creatorSessionId] : [])))];
  // The one session that drew it, named on the card (AFK-3455); none where several did.
  const drawer = drawers.length === 1 ? ((await sessionsNamed(drawers)).get(drawers[0]) ?? null) : null;
  return {
    names: "epic",
    ref: epic.ref,
    title: epic.title,
    label: epic.label,
    colour: epic.colour,
    productId: epic.productId,
    productName: (await getProduct(epic.productId))?.name ?? "",
    progress: await epicProgress(members),
    drawnBy: drawers.length,
    drawer,
  };
}

/**
 * A session's card — an exploration's, a pass's or a manager's, which
 * `pass` and `role` tell apart: status from the live map, as every session list
 * reads it — a stored status would call every exploration ever started
 * forever in flight (TODO-56) — and its yield as two counts.
 */
async function explorationPreview(session: HarnessSession): Promise<ExplorationPreview> {
  const [live] = await liveStatus.withLiveStatus([session]);
  const altitude = session.altitude === "client" ? "client" : "product";
  const name =
    altitude === "client"
      ? (await getClient(session.attachId))?.name
      : (await getProduct(session.attachId))?.name;
  return {
    names: "exploration",
    ref: session.ref!,
    title: session.title,
    where: { altitude, id: session.attachId, name: name ?? "" },
    pass: isPassJob(session.job) ? session.job : null,
    role: isRoleJob(session.job) ? session.job : null,
    status: live.status,
    rest: live.rest ?? null,
    asks: live.asks,
    epics: (await epicsCreatedBy([session.id]))[session.id]?.length ?? 0,
    filed: (await todosFiledBy([session.id]))[session.id]?.length ?? 0,
  };
}
