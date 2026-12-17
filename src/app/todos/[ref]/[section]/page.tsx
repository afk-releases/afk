import { notFound } from "next/navigation";
import EpicAlone from "@/components/EpicAlone";
import TodoAlone from "@/components/TodoAlone";
import { getEpic } from "@/lib/store/bound/epics";
import { getTodo } from "@/lib/store/bound/products";
import { refScope } from "@/lib/scope-server";
import { holdBackHref, holdInboxOf } from "@/lib/hold-inbox";
import { EPIC_SECTIONS, isRefSection, TODO_SECTIONS } from "@/lib/ref-sections";
import { todoMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/todos/[ref]/[section]">) {
  return todoMetadata((await props.params).ref);
}

/**
 * One section of a ref's page, on a page of its own (AFK-3454, P4 of
 * AFK-3411's plan): below `lg` a todo's or an epic's page is a summary, and
 * each of its rows opens one of `REF_SECTIONS` here. Its back is a step back
 * to the summary where it was opened from there, else a push up to the
 * ref's page. At `lg` and up the ref's page draws every section, so this
 * replaces itself with it (`DeskReplaces`).
 *
 * A section the kind doesn't have (an epic's path, a todo's drawers) is a
 * 404; one it has but holds nothing in says so.
 */
export default async function RefSectionPage(props: PageProps<"/todos/[ref]/[section]">) {
  const { ref, section } = await props.params;
  if (!isRefSection(section)) notFound();
  const todo = await getTodo(ref);
  if (todo) {
    if (!TODO_SECTIONS.includes(section)) notFound();
    const scope = await refScope(todo.productId);
    const inbox = scope && todo.hold && todo.hold !== "request" ? holdBackHref(scope.slug, await holdInboxOf(todo)) : null;
    return (
      <TodoAlone
        key={todo.id}
        refId={todo.ref}
        scope={scope}
        todosHref={scope ? `/p/${encodeURIComponent(scope.slug)}/todos/${encodeURIComponent(todo.ref)}` : null}
        inboxHref={inbox}
        section={section}
      />
    );
  }
  const epic = await getEpic(ref);
  if (!epic || !EPIC_SECTIONS.includes(section)) notFound();
  const scope = await refScope(epic.productId);
  return (
    <EpicAlone
      key={epic.id}
      refId={epic.ref}
      scope={scope}
      todosHref={scope ? `/p/${encodeURIComponent(scope.slug)}/todos?epic=${encodeURIComponent(epic.ref)}` : null}
      section={section}
    />
  );
}
