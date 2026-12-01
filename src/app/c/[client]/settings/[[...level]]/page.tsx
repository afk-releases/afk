import { notFound } from "next/navigation";
import SettingsScreen from "@/components/SettingsScreen";
import { clientScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/c/[client]/settings/[[...level]]">) {
  return scopedPageMetadata("client", (await props.params).client, "settings");
}

/**
 * A client's Settings (AFK-980): `/c/<slug>/settings`, and its All clients
 * tab at `/c/<slug>/settings/all`, which keeps the switcher on the client.
 */
export default async function ClientSettingsPage(props: PageProps<"/c/[client]/settings/[[...level]]">) {
  const { client, level = [] } = await props.params;
  const { scope } = await clientScope(client);
  if (level.length === 0) return <SettingsScreen scope={scope} level="client" />;
  if (level.length === 1 && level[0] === "all") return <SettingsScreen scope={scope} level="all" />;
  notFound();
}
