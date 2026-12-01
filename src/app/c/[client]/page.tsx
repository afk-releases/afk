import ClientView from "@/components/ClientView";
import { clientScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/c/[client]">) {
  return scopedPageMetadata("client", (await props.params).client);
}

/** A client's Overview (AFK-834): its dashboard (AFK-981), and the products it owns. */
export default async function ClientOverview(props: PageProps<"/c/[client]">) {
  const { client } = await props.params;
  const { scope } = await clientScope(client);
  return scope.kind === "client" ? <ClientView scope={scope} /> : null;
}
