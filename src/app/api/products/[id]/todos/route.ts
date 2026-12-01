import { NextResponse } from "next/server";
import { epicsOnProduct } from "@/lib/store/bound/epics";
import { closedTodoCounts, closedTodoPage, getProduct, listOpenTodosForProduct, openTodoIdsMatching, setTodoAcceptance } from "@/lib/store/bound/products";
import { createTodoWith } from "@/lib/store/bound/todo-writes";
import { type ClosedTodosPage, type ProductTodoMaps, type ProductTodos } from "@/lib/domain/route-contracts";
import { BY_HUMAN, listedFromWire, listedOnWire } from "@/lib/domain/todos";
import { actorFrom } from "@/lib/actor";
import { personFrom } from "@/lib/sign-in";
import { stepsTextRefusal } from "@/lib/person-only";
import { closedFilterOf, decodeClosedCursor, encodeClosedCursor } from "@/lib/closed-page";
import { epicSummariesFor, productTodoMapsFor } from "@/lib/todo-maps";
import { readRoute } from "@/lib/read-memo";
import { listedIdsFor, mapsFor, waitsFor } from "@/lib/ref-sight";
import { seesProduct, type Sight } from "@/lib/sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A product's Todos (AFK-724). Bare, its open, iced and scheduled
 * halves as list rows with their maps, the epics their containers draw, how
 * many closed todos match `kind=`, `by=`, `epics=` and `q=`, and where `q=`
 * searches, which open todos it keeps (AFK-833). With `rows=lean`, as the
 * tab asks, the open rows leave their null fields off (AFK-2160), which keeps
 * 500 of them under 1 MiB; a tab still on the release before asks without it,
 * and reads every field. With `half=closed`, one page
 * of the closed half after `cursor=`, narrowed the same way, with the half's
 * counts. Neither grows with closed history but by the page asked for.
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const url = new URL(req.url);
  const filter = closedFilterOf(url.searchParams);

  if (url.searchParams.get("half") === "closed") {
    const [page, counts] = await Promise.all([
      closedTodoPage(id, filter, decodeClosedCursor(url.searchParams.get("cursor")), limitOf(url.searchParams)),
      closedTodoCounts(id, filter),
    ]);
    const payload: ClosedTodosPage = {
      todos: page.todos,
      next: page.next ? encodeClosedCursor(page.next) : null,
      counts,
      ...(await productTodoMapsFor(page.todos)),
    };
    return NextResponse.json(payload);
  }

  const searching = (filter.words ?? []).length > 0;
  const [todos, counts, epics] = await Promise.all([
    listOpenTodosForProduct(id),
    closedTodoCounts(id, filter),
    epicsOnProduct(id).then(epicSummariesFor),
  ]);
  const matching = searching ? await openTodoIdsMatching(id, { kinds: [], words: filter.words }) : null;
  const payload: ProductTodos = {
    todos: url.searchParams.get("rows") === LEAN ? todos.map(listedOnWire) : todos,
    closedCount: counts.matching,
    epics,
    ...(matching ? { matching } : {}),
    ...(await productTodoMapsFor(todos)),
  };
  return NextResponse.json(payload);
}, { memo: true, sight: todosFor });

/**
 * The Todos tab as one person may see it (AFK-1131): its maps name no other
 * product's work, and an epic homed where they hold no role draws no
 * container, its members reading as in no epic beyond the pane's line.
 */
async function todosFor(payload: ProductTodos | ClosedTodosPage, sight: Sight, req: Request): Promise<ProductTodos | ClosedTodosPage> {
  const rows = payload.todos.map(listedFromWire);
  const waitSeen = await waitsFor(rows, sight);
  // A row names its epic and its filer by id, so those go where the maps cut what they name (AFK-3785).
  const seenBy = (maps: ProductTodoMaps) => listedIdsFor(rows.map(waitSeen), maps.todoEpicHidden, sight);
  if (!("epics" in payload)) {
    const cut = mapsFor(payload, sight);
    return { ...cut, todos: await seenBy(cut) };
  }
  const cut = mapsFor(payload, sight);
  const seen = await seenBy(cut);
  const lean = new URL(req.url).searchParams.get("rows") === LEAN;
  return { ...cut, todos: lean ? seen.map(listedOnWire) : seen, epics: cut.epics.filter((e) => seesProduct(sight, e.productId)) };
}

/**
 * How many closed rows a request asks for: a page by default, and up to the
 * rows a board already holds when it refetches them all at once on a nudge.
 */
function limitOf(params: URLSearchParams): number | undefined {
  const n = Number(params.get("limit"));
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_CLOSED_ROWS) : undefined;
}

/** The `rows=` that asks for the open rows without their null fields (AFK-2160). */
const LEAN = "lean";

/** The most closed rows one request returns. */
const MAX_CLOSED_ROWS = 1000;

// Create. Its place is when it was filed (AFK-2910); nothing moves it.
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  if (!await getProduct(id)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const body = await req.json();
  const title = String(body.title ?? "").trim();
  if (!title) {
    return NextResponse.json({ error: "title required" }, { status: 400 });
  }
  const text = textOf(body.body);
  const acceptance = textOf(body.acceptance);
  // A proof's steps file a long todo, or criteria, only as a vetted copy of an afk todo, under its seal (AFK-10787, AFK-11905).
  const steps = stepsTextRefusal(req, { title: String(body.title ?? ""), body: text, acceptance, seal: body.seal });
  if (steps) return steps;
  // The board's text box is the one create path a person types into; every
  // other one is a tool call. That is the whole of how the column is filled,
  // but for an environment's driver (AFK-1367): a Do filing through the
  // route, which is an agent's, never a person's.
  const filedBy = personFrom(req)?.startsWith("driver:") ? { creator: "agent" as const } : { ...BY_HUMAN, person: await actorFrom(req) };
  return NextResponse.json({ todo: await fileWithCriteria([id, title, filedBy, text], acceptance) }, { status: 201 });
}

/** A posted field as text, or none. */
function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** File a todo with its sealed criteria, where it has any, so its filing entry holds them (AFK-11905). */
async function fileWithCriteria(args: Parameters<typeof createTodoWith>[0], acceptance: string) {
  if (!acceptance.trim()) return (await createTodoWith(args, null)).todo;
  const filed = await createTodoWith(args, (t) => setTodoAcceptance(null, t.id, acceptance));
  return filed.also ?? filed.todo;
}
