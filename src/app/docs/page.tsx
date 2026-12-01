import NotAtScope from "@/components/NotAtScope";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Docs" };

/** Docs at All: not a page, since docs belong to a client or a product (AFK-829). */
export default function DocsAtAll() {
  return <NotAtScope page="docs" scope={ALL} />;
}
