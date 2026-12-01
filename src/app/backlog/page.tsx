import { redirect } from "next/navigation";
import { redirectOldScope } from "@/lib/scope-server";

/**
 * Up next on Activity replaced Backlog (AFK-3593): an old link or bookmark
 * lands there, at All, and an old `?product=` one at its scope.
 */
export default async function BacklogAtAll(props: PageProps<"/backlog">) {
  await redirectOldScope("activity", await props.searchParams);
  redirect("/activity");
}
