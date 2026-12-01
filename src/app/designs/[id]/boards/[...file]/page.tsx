import { notFound } from "next/navigation";
import DesignBoardAlone from "@/components/DesignBoardAlone";
import { loadDesignPage, versionParam } from "@/lib/design-page";

/**
 * One board alone (AFK-845), at its real size, panning where it is wider
 * than the screen: a desk board opened from its silhouette on a phone, or
 * any board's caption at the desk.
 */
export default async function DesignBoardPage(props: PageProps<"/designs/[id]/boards/[...file]">) {
  const { id, file } = await props.params;
  const data = await loadDesignPage(id, versionParam((await props.searchParams).v));
  const path = file.join("/");
  const board = data?.manifest.boards.find((b) => b.file === path);
  if (!data || !board) notFound();
  return <DesignBoardAlone data={data} board={board} />;
}
