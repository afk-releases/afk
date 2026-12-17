import { notFound } from "next/navigation";
import TeamRecord from "@/components/TeamRecord";
import { clientScope } from "@/lib/scope-server";
import { teamAt } from "@/lib/store/bound/teams";
import { tabTitle } from "@/lib/tab-title";

export async function generateMetadata(props: PageProps<"/c/[client]/teams/[team]">) {
  const { client } = await props.params;
  const { scope } = await clientScope(client);
  return { title: tabTitle({ name: "Team", scope: scope.kind === "client" ? scope.name : undefined }) };
}

/**
 * A team's record (AFK-14294), at its client's path: the gate checked the
 * client the path names, so a team of another client is a 404 here.
 */
export default async function ClientTeam(props: PageProps<"/c/[client]/teams/[team]">) {
  const { client, team } = await props.params;
  const { scope } = await clientScope(client);
  const at = await teamAt(team);
  if (scope.kind !== "client" || at?.clientId !== scope.id) notFound();
  return <TeamRecord teamId={team} clientSlug={scope.slug} />;
}
