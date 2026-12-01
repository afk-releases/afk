import { todoMetadata } from "@/lib/tab-title-server";

/** Its tab is the todo's, as the list will name it once it loads (AFK-867). */
export async function generateMetadata(props: PageProps<"/p/[product]/todos/[ref]">) {
  const { product, ref } = await props.params;
  return todoMetadata(ref, product);
}

/** Todos with one selected: the layout reads the ref from the path (AFK-833). */
export default function TodoInTodosPage() {
  return null;
}
