import TodosScreen from "@/components/TodosScreen";
import { pageHref } from "@/lib/scope";
import { productScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: LayoutProps<"/p/[product]/todos">) {
  return scopedPageMetadata("product", (await props.params).product, "todos");
}

/**
 * Todos at a product's scope (AFK-833): `/p/<slug>/todos`, and a selected
 * todo at `/p/<slug>/todos/<ref>`. The screen is the layout's, so a plain
 * click on a row — which writes the ref into the path — keeps the list
 * mounted; the two pages under it draw nothing of their own.
 */
export default async function TodosLayout(props: LayoutProps<"/p/[product]/todos">) {
  const { product } = await props.params;
  const { scope } = await productScope(product);
  if (scope.kind !== "product") return null;
  return (
    <>
      <TodosScreen key={scope.id} productId={scope.id} path={pageHref("todos", scope)} />
      {props.children}
    </>
  );
}
