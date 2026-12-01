import { NextResponse } from "next/server";
import { onHub } from "@/lib/hub";
import { askReleaseReview, refreshReleaseEvidence } from "@/lib/release-evidence";
import { hubReleaseView } from "@/lib/release-train";

export const dynamic = "force-dynamic";

/**
 * Review now (AFK-1143; AFK-1751): ask a release Verify of the range
 * Install now would install, where none covers it and none is under way.
 * The release review sweep asks one a day; this asks one at once. Install
 * now never waits on it. The evidence is read afresh before it answers.
 */
export async function POST() {
  try {
    // Only a hub installs afk (AFK-2282): off one there is no range, and the ask below refuses.
    const to = onHub() ? ((await hubReleaseView())?.built?.sha ?? null) : null;
    const r = await askReleaseReview(to);
    // Whoever pressed it sees its line, never the one from before the press.
    await refreshReleaseEvidence(to);
    return NextResponse.json({ asked: r.asked, state: r.review?.state ?? null, ...(r.why ? { why: r.why } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 409 });
  }
}
