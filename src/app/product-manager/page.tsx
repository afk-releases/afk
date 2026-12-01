import NotAtScope from "@/components/NotAtScope";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Product manager" };

/** A manager at All: not a page, since each is per product (AFK-829). */
export default function ManagerAtAll() {
  return <NotAtScope page="product-manager" scope={ALL} />;
}
