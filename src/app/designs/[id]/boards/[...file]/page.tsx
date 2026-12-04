import { notFound } from "next/navigation";
import DesignView from "@/components/DesignView";
import { loadDesignPage, versionParam } from "@/lib/design-page";

/**
 * A board's own address (AFK-11930): its design's page with that board open
 * full screen, so an address shared or opened in a new tab shows the board,
 * and Close leaves the page at it. `DesignView` reads the board from the
 * address; an unknown board is not found.
 */
export default async function DesignBoardPage(props: PageProps<"/designs/[id]/boards/[...file]">) {
  const { id, file } = await props.params;
  const data = await loadDesignPage(id, versionParam((await props.searchParams).v));
  const path = file.join("/");
  if (!data || !data.manifest.boards.some((b) => b.file === path)) notFound();
  return <DesignView key={`${data.id}@${data.version}`} data={data} />;
}
