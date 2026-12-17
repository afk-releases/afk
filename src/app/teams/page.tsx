import { TeamsNotAtScope } from "@/components/NotAtScope";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Teams" };

/** Teams at All: not a page, since teams belong to a client (AFK-14294). */
export default function TeamsAtAll() {
  return <TeamsNotAtScope scope={ALL} />;
}
