"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type ClosedTodosPage, type ProductTodoMaps, type ProductTodos, type TodoPane } from "@/lib/domain/route-contracts";
import { listedFromWire, type ListedTodo } from "@/lib/domain/todos";
import { failureLine, readReply, useDetail, usePollCadence, useUrlState } from "@/lib/client-data";
import { behindBuild } from "@/lib/build-client";
import { useLive } from "@/lib/live-client";
import { useTodoPane } from "@/lib/todo-pane-client";
import { SEARCH_SETTLE_MS, useSettled } from "@/hooks/use-settled";
import Loading from "./Loading";
import TodoBoard, { useTodoPath } from "./TodoBoard";
import { refetchHeaders } from "@/lib/refetch-mark";

/**
 * What feeds a product's Todos (AFK-724, AFK-833). The open halves come whole
 * from `./todos`, with the ids the search keeps; the closed half pages from
 * `?half=closed` as you scroll, narrowed by the board's own `?kind=`, `?by=`,
 * `?owner=` (AFK-1132), `?epics=` and `?q=`, and only once Closed is what you look at. A todo the
 * path names that neither holds is read on its own, so a link to an old
 * closed todo opens it without paging back to it.
 */
export default function ProductTodosTab({
  productId,
  path,
  onChanged,
}: {
  productId: string;
  /** The list's own path, `/p/<slug>/todos`: a selected todo is under it. */
  path: string;
  /** The store moved under an act here. */
  onChanged?: () => void;
}) {
  const [kindFilter] = useUrlState("kind", null);
  const [byFilter] = useUrlState("by", null);
  const [ownerFilter] = useUrlState("owner", null);
  const [epicsFilter] = useUrlState("epics", null);
  const [queryParam] = useUrlState("q", null);
  const [listFilter] = useUrlState("todos", "open", ["open", "iced", "scheduled", "closed"] as const);
  const [selectedTodoRef] = useTodoPath(path);

  const base = `/api/products/${encodeURIComponent(productId)}/todos`;
  const query = new URLSearchParams();
  if (kindFilter) query.set("kind", kindFilter);
  if (byFilter) query.set("by", byFilter);
  if (ownerFilter) query.set("owner", ownerFilter);
  if (epicsFilter) query.set("epics", epicsFilter);
  // The box writes `?q=` at every key; the reads follow once typing pauses.
  const words = useSettled((queryParam ?? "").trim(), SEARCH_SETTLE_MS);
  if (words) query.set("q", words);
  const qs = query.toString();

  // The open rows without their null fields, put back below (AFK-2160).
  const { data, failure, refresh } = useDetail<ProductTodos>(`${base}?${qs ? `${qs}&` : ""}rows=lean`);
  const inOpen = selectedTodoRef !== null && (data?.todos.some((t) => t.ref === selectedTodoRef) ?? false);
  // A named todo the open rows do not hold: read whole, which is what its
  // pane reads anyway, and the board's only way to know it is closed.
  const lookup = useTodoPane(data && selectedTodoRef !== null && !inOpen ? selectedTodoRef : null);
  const pane = lookup.pane;
  const named = pane && pane.todo.productId === productId ? pane : null;
  const closed = useClosedHalf(
    `${base}?half=closed${qs ? `&${qs}` : ""}`,
    listFilter === "closed" || named?.todo.state === "closed",
  );

  if (!data) return <Loading className="p-3" failure={failure} />;

  const rows: ListedTodo[] = data.todos.map(listedFromWire);
  const seen = new Set(rows.map((t) => t.id));
  for (const t of closed.page?.todos ?? []) if (!seen.has(t.id)) (rows.push(t), seen.add(t.id));
  if (named && !seen.has(named.todo.id)) rows.push(named.todo);
  const maps = mergeMaps([data, closed.page, named ? paneMaps(named) : null]);

  return (
    <TodoBoard
      productId={productId}
      base={path}
      matching={data.matching ? new Set(data.matching) : null}
      todos={rows}
      {...maps}
      epics={data.epics}
      closedCount={closed.page?.counts.matching ?? data.closedCount}
      closedCounts={closed.page?.counts}
      closedMore={closed.page?.next ? { load: closed.more, loading: closed.loading } : null}
      closedPending={closed.on && !closed.page}
      closedFailure={closed.failure}
      resolving={selectedTodoRef !== null && !inOpen && !pane && !lookup.missing}
      onChanged={() => {
        refresh();
        closed.refresh();
        onChanged?.();
      }}
    />
  );
}

/** One todo's pane as the maps a board reads. */
function paneMaps(pane: TodoPane): ProductTodoMaps {
  const ref = pane.todo.ref;
  return {
    todoSessions: pane.session ? { [ref]: pane.session } : {},
    todoDocs: pane.attachments.length ? { [ref]: pane.attachments } : {},
    todoNeeds: { [ref]: pane.needs },
    todoPlacing: pane.placing ? { [ref]: pane.placing } : {},
    todoFiledBy: pane.filedBy ? { [ref]: pane.filedBy } : {},
    todoEpic: pane.epic ? { [ref]: pane.epic } : {},
    todoEpicHidden: pane.epicHidden ? [ref] : [],
    todosClassifying: pane.classifying ? [ref] : [],
    todoAmends: pane.amends ? { [ref]: pane.amends } : {},
    todoAgreement: pane.agreement ? [ref] : [],
  };
}

/** Several lists' maps as one: each is keyed by ref and holds only its own rows. */
function mergeMaps(parts: (ProductTodoMaps | null | undefined)[]): ProductTodoMaps {
  const out: ProductTodoMaps = {
    todoSessions: {},
    todoDocs: {},
    todoNeeds: {},
    todoPlacing: {},
    todoFiledBy: {},
    todoEpic: {},
    todoEpicHidden: [],
    todosClassifying: [],
    todoAmends: {},
    todoAgreement: [],
  };
  for (const p of parts) {
    if (!p) continue;
    Object.assign(out.todoSessions, p.todoSessions);
    Object.assign(out.todoDocs!, p.todoDocs);
    Object.assign(out.todoNeeds, p.todoNeeds);
    Object.assign(out.todoPlacing, p.todoPlacing);
    Object.assign(out.todoFiledBy!, p.todoFiledBy);
    Object.assign(out.todoEpic, p.todoEpic);
    Object.assign(out.todoAmends!, p.todoAmends);
    out.todoEpicHidden!.push(...(p.todoEpicHidden ?? []));
    out.todoAgreement!.push(...(p.todoAgreement ?? []));
    out.todosClassifying.push(...p.todosClassifying.filter((r) => !out.todosClassifying.includes(r)));
  }
  return out;
}

/** The closed rows the board asks for first, and on each Load more. */
const CLOSED_PAGE = 50;

/**
 * The closed half, paged (AFK-724). Off, it reads nothing. On, it reads the
 * first page, adds a page per `more`, and on a nudge reads again as many rows
 * as it holds, in one request, so a close or a reopen shows wherever it lands.
 */
export function useClosedHalf(endpoint: string, on: boolean) {
  const [state, setState] = useState<{ endpoint: string; page: ClosedTodosPage | null; loading: boolean; failure?: string | null }>({
    endpoint,
    page: null,
    loading: false,
  });
  const current = useRef(state);
  current.current = state;

  const read = useCallback(async (refetch: boolean) => {
    // A page behind the server's build reads nothing more (AFK-2875).
    if (behindBuild()) return;
    const shown = current.current.endpoint === endpoint ? current.current.page : null;
    const held = shown?.todos.length ?? 0;
    // Why the first page couldn't be read, in failureLine's words, while no
    // page is drawn (AFK-8509); a refetch that fails over a page says nothing.
    const failed = (line: string) =>
      setState((s) => (s.endpoint === endpoint && s.page ? s : { endpoint, page: null, loading: false, failure: line }));
    let res: Response;
    try {
      // A nudge or the poll reads again a page already drawn: a refetch (AFK-6307).
      const url = `${endpoint}&limit=${Math.max(CLOSED_PAGE, held)}`;
      res = await (refetch && shown ? fetch(url, { headers: refetchHeaders() }) : fetch(url));
    } catch (e) {
      // The next nudge or poll retries.
      failed(await failureLine(e));
      return;
    }
    const reply = await readReply<ClosedTodosPage>(res);
    if (!reply.ok) return failed(reply.line);
    const page = reply.data;
    setState((s) => ({ endpoint, page, loading: s.endpoint === endpoint ? s.loading : false }));
  }, [endpoint]);
  const refresh = useCallback(() => read(false), [read]);
  const again = useCallback(() => read(true), [read]);

  const more = useCallback(async () => {
    const s = current.current;
    if (s.endpoint !== endpoint || !s.page?.next || s.loading) return;
    setState({ ...s, loading: true });
    try {
      const res = await fetch(`${endpoint}&cursor=${encodeURIComponent(s.page.next)}`);
      if (!res.ok) return;
      const next: ClosedTodosPage = await res.json();
      setState((now) => {
        if (now.endpoint !== endpoint || !now.page) return now;
        const ids = new Set(now.page.todos.map((t) => t.id));
        return {
          endpoint,
          loading: false,
          page: {
            ...mergeMaps([now.page, next]),
            todos: [...now.page.todos, ...next.todos.filter((t) => !ids.has(t.id))],
            next: next.next,
            counts: next.counts,
          },
        };
      });
    } catch {
      // Transient; the row stays, and scrolling to it again retries.
    } finally {
      setState((now) => (now.loading ? { ...now, loading: false } : now));
    }
  }, [endpoint]);

  const live = useLive(on ? again : null);
  const cadence = usePollCadence(live);
  useEffect(() => {
    if (!on) return;
    void again();
    const t = setInterval(again, cadence);
    return () => clearInterval(t);
  }, [on, again, cadence]);

  return {
    on,
    page: on && state.endpoint === endpoint ? state.page : null,
    failure: on && state.endpoint === endpoint && !state.page ? (state.failure ?? null) : null,
    loading: state.loading,
    more,
    refresh: on ? refresh : () => {},
  };
}
