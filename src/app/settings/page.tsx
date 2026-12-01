import SettingsScreen from "@/components/SettingsScreen";
import { ALL } from "@/lib/scope";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Settings" };

/**
 * Settings at All clients (AFK-980): afk itself. The GitHub App's setup URL
 * and its created redirect land on `/settings#apps-and-integrations`, which is why
 * All clients is the bare path.
 */
export default function SettingsPage() {
  return <SettingsScreen scope={ALL} level="all" />;
}
