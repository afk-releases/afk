"use client";

import { useSearchParams } from "next/navigation";
import PageHeader from "./PageHeader";
import ProductTodosTab from "./ProductTodosTab";
import { useTodoPath } from "./TodoBoard";

/**
 * Todos at a product's scope (AFK-833): `/p/<slug>/todos`, the list beside
 * the detail, and `/p/<slug>/todos/<ref>` with that todo selected. It was the
 * product page's Todos tab, with a session pane beside it; a Do's session
 * opens on its own page now (AFK-831), so nothing sits beside the detail.
 *
 * Held by the route's layout, so selecting a todo changes the path without
 * remounting the list: its scroll, its loaded closed pages and its search
 * stay where they were.
 */
export default function TodosScreen({ productId, path }: { productId: string; path: string }) {
  // Below `lg` a todo or an epic drilled into takes the screen, and its own
  // back row says where it goes (AFK-986): the header would be a second
  // title above it.
  const [ref] = useTodoPath(path);
  const epic = useSearchParams()?.get("epic") ?? null;
  const drilledIn = ref !== null || epic !== null;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className={drilledIn ? "max-lg:hidden" : ""}>
        <PageHeader title="Todos" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ProductTodosTab productId={productId} path={path} />
      </div>
    </div>
  );
}
