import { notFound, redirect } from "next/navigation";
import EpicAlone from "@/components/EpicAlone";
import TodoAlone from "@/components/TodoAlone";
import { getEpic } from "@/lib/store/bound/epics";
import { getJourney } from "@/lib/store/bound/journeys";
import { getTodo, listProductNames } from "@/lib/store/bound/products";
import { getSessionByRef } from "@/lib/store/bound/sessions";
import { refScope } from "@/lib/scope-server";
import { hrefForSession } from "@/lib/session-where";
import { holdBackHref, holdInboxOf } from "@/lib/hold-inbox";
import { todoMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/todos/[ref]">) {
  return todoMetadata((await props.params).ref);
}

/**
 * A ref's own page. A todo renders here, on its own (AFK-833): what ⌘-click
 * on a Todos row or a ref chip opens, and where `todoHref` and `refHref`
 * send a link. Its sidebar is scoped to its product, and "Show in Todos"
 * goes to that product's list with it selected. `?doc=` opens one of its
 * attachments, as the pane does in the list.
 *
 * A ref may name an exploration instead (AFK-174), minted from the same
 * counter, and that resolves to the session where it lives —
 * `hrefForSession`, the one spelling of a session link — so AFK-174 in prose
 * opens the exploration that drew the work, and whatever query it was given
 * rides along. Or it may name an epic (AFK-205), which renders here on its
 * own page (AFK-3453), its sidebar on its home product whatever product its
 * members are on: `epicHref` sends every epic link through here, and its
 * `?doc=` opens a drawer's plan where it sits. A journey's ref opens its
 * page on its product's Journeys (AFK-1856).
 *
 * An ask's or a trust todo's page goes back to the Inbox when arrived at cold
 * (AFK-3452, Decided 7 of AFK-3411's plan), at its product: to its item while
 * it waits on you, and to its History row once it has settled.
 */
export default async function TodoPage(props: PageProps<"/todos/[ref]">) {
  const { ref } = await props.params;
  const todo = await getTodo(ref);
  if (todo) {
    const scope = await refScope(todo.productId);
    const inbox = scope && todo.hold && todo.hold !== "request" ? holdBackHref(scope.slug, await holdInboxOf(todo)) : null;
    return (
      <TodoAlone
        key={todo.id}
        refId={todo.ref}
        scope={scope}
        todosHref={scope ? `/p/${encodeURIComponent(scope.slug)}/todos/${encodeURIComponent(todo.ref)}` : null}
        inboxHref={inbox}
      />
    );
  }

  // An epic opens its own page (AFK-3453), its sidebar on its home product
  // and its back up to that product's Todos with it selected.
  const epic = await getEpic(ref);
  if (epic) {
    const scope = await refScope(epic.productId);
    return (
      <EpicAlone
        key={epic.id}
        refId={epic.ref}
        scope={scope}
        todosHref={scope ? `/p/${encodeURIComponent(scope.slug)}/todos?epic=${encodeURIComponent(epic.ref)}` : null}
      />
    );
  }

  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(await props.searchParams)) {
    for (const one of Array.isArray(value) ? value : [value ?? ""]) params.append(name, one);
  }
  let href: string | null = null;
  // A journey opens its own page, on its product's Journeys (AFK-1856).
  const journey = await getJourney(ref);
  if (journey) {
    const product = (await listProductNames()).find((p) => p.id === journey.productId);
    href = product ? `/p/${encodeURIComponent(product.slug)}/journeys/${encodeURIComponent(journey.ref)}` : null;
  } else {
    const session = await getSessionByRef(ref);
    href = session && (await hrefForSession(session));
  }
  if (!href) notFound();
  const [path, query = ""] = href.split("?");
  for (const [name, value] of new URLSearchParams(query)) params.set(name, value);
  redirect(params.size > 0 ? `${path}?${params}` : path);
}
