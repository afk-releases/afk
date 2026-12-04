import { NextResponse } from "next/server";
import { isClickOp } from "@/lib/click-op";
import { clickOpsOn } from "@/lib/click-ops-switch";
import { listClickOpRuns } from "@/lib/store/bound/click-op-runs";
import { getTodo } from "@/lib/store/bound/products";
import { settingsWords } from "@/lib/settings-click-op";
import { paneReachOf } from "@/lib/click-op-declared";
import { approverSeen } from "@/lib/click-op-platforms-view";
import { sightFrom } from "@/lib/sight-header";
import type { Sight } from "@/lib/sight";
import { currentRules } from "@/lib/redaction-rules";
import { redactText } from "@/lib/redaction";
import type { ClickOpRun } from "@/lib/domain/click-ops";
import type { PaneReach } from "@/lib/domain/click-op-platforms";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A click op's driver runs, newest first, each with its lines and stills
 * (AFK-10220), and whether Click ops are on: what its pane draws after
 * Approve. Any other todo has none. On an open click op on afk's own
 * Settings, `settings` is what its write does, worded by afk's code from the
 * write and the store as they stand now (AFK-10224): the effect, who or what
 * it reaches before and after, where it changes, and its undo. On a click op
 * in afk's browser, `reach` is where its driver would go now, every host by
 * kind and who declared its platform, with the hash Approve sends
 * (AFK-11816), the approving product named only to a reader who sees it
 * (AFK-12454). A run's kept script output, redacted as it was written, is
 * redacted again with the rules as they are now, as a transcript's read is
 * (AFK-11889): a rule added since the run masks it here too. Only the newest
 * run, the one the pane draws, carries its output; an older one's is null
 * (AFK-11874), so a 2 s poll of a live run sends one run's output at most.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  // Side by side, so the reach adds no link to the look's chain (Verification standard 2.18).
  const [settings, on, runs, reach] = await Promise.all([
    isClickOp(todo) && todo.clickOp.settings && todo.state === "open" ? settingsWords(todo.clickOp.settings, todo.productId) : null,
    clickOpsOn(),
    isClickOp(todo) && !todo.clickOp.settings ? listClickOpRuns(todo.id, 5) : [],
    paneReachOf(todo),
  ]);
  return NextResponse.json({ on, runs: await redactedRuns(runs), settings, reach: reachSeen(reach, sightFrom(req)) });
}

/** The reach with its approving product cut where the reader doesn't see it (AFK-12454). */
function reachSeen(reach: PaneReach | null, sight: Sight): PaneReach | null {
  return reach?.declared ? { ...reach, declared: approverSeen(reach.declared, sight) } : reach;
}

/** The runs with the newest one's kept output redacted again by the rules as they are now, gathered only where it has output, and every older one's output null. */
async function redactedRuns(runs: ClickOpRun[]): Promise<ClickOpRun[]> {
  const sent = runs.map((r, i) => (i === 0 || r.output === null ? r : { ...r, output: null }));
  const newest = sent[0];
  if (!newest || newest.output === null) return sent;
  const rules = await currentRules();
  return [{ ...newest, output: redactText(newest.output, rules).text }, ...sent.slice(1)];
}
