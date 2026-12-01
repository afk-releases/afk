import NotAtScope from "@/components/NotAtScope";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Journeys" };

/** Journeys at All: not a page, since journeys are per product (AFK-1856). */
export default function JourneysAtAll() {
  return <NotAtScope page="journeys" scope={ALL} />;
}
