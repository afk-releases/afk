import { notFound } from "next/navigation";
import DesignView from "@/components/DesignView";
import { loadDesignPage, versionParam } from "@/lib/design-page";

/**
 * A design's own page (AFK-845): its boards in sandboxed frames from the
 * design origin, scaled to fit, with their captions and the design's notes;
 * a version picker, who drew it, and Share…. `?v=` names a version, the
 * latest where it is absent. The switcher moves to the design's owner. A
 * board opens full screen over it at the board's own address (AFK-11930).
 */
export default async function DesignPage(props: PageProps<"/designs/[id]">) {
  const { id } = await props.params;
  const data = await loadDesignPage(id, versionParam((await props.searchParams).v));
  if (!data) notFound();
  return <DesignView key={`${data.id}@${data.version}`} data={data} />;
}
