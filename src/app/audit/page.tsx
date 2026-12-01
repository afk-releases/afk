import ScopedScreen from "@/components/ScopedScreen";
import { ALL_SCOPE } from "@/lib/scope-server";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Audit" };

/** Audit at All clients (AFK-1041): every decision a person made, and on what authority. */
export default function AuditPage() {
  return <ScopedScreen page="audit" scope={ALL_SCOPE} />;
}
