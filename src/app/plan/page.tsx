import NotAtScope from "@/components/NotAtScope";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Plan" };

/** Plan at All: not a page, since a Plan orders one product's work (AFK-1185, AFK-3592). */
export default function PlanAtAll() {
  return <NotAtScope page="plan" scope={ALL} />;
}
