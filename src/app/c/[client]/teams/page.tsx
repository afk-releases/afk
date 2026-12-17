import TeamsView from "@/components/TeamsView";
import { clientScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/c/[client]/teams">) {
  return scopedPageMetadata("client", (await props.params).client, "teams");
}

/** A client's Teams (AFK-14294): the outside teams its work waits on, read by anyone with a role at the client or at any of its products. */
export default async function ClientTeams(props: PageProps<"/c/[client]/teams">) {
  const { scope } = await clientScope((await props.params).client);
  return scope.kind === "client" ? <TeamsView client={scope} /> : null;
}
