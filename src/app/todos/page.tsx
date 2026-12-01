import NotAtScope from "@/components/NotAtScope";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Todos" };

/** Todos at All: not a page, since Todos are per product (AFK-829). */
export default function TodosAtAll() {
  return <NotAtScope page="todos" scope={ALL} />;
}
