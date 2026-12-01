import { redirect } from "next/navigation";

/** Plan replaced the Roadmap (AFK-3592): an old link or bookmark lands on it. */
export default function RoadmapAtAll() {
  redirect("/plan");
}
