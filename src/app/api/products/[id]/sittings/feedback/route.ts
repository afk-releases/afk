import { NextResponse } from "next/server";
import { feedbackInSitting } from "@/lib/sitting";
import { DEMO_FEEDBACK_MAX } from "@/lib/domain/demo-deck";
import { notAPersonRefusal } from "@/lib/person-only";
import { refused } from "../refusals";

type Params = { params: Promise<{ id: string }> };

/**
 * The stage's feedback control (AFK-410): a line about the demo itself, not
 * any slide. Recorded on the current deck, then delivered to the product
 * manager as an answer is (AFK-521).
 */
export async function POST(req: Request, { params }: Params) {
  const notAPerson = notAPersonRefusal(req, "Feedback on the kick-off");
  if (notAPerson) return notAPerson;
  const { id } = await params;
  const body = await req.json();
  const line = typeof body.line === "string" ? body.line.trim() : "";
  if (!line) return NextResponse.json({ error: "line is required" }, { status: 400 });
  if (line.length > DEMO_FEEDBACK_MAX) {
    return NextResponse.json({ error: `keep it under ${DEMO_FEEDBACK_MAX} characters` }, { status: 400 });
  }
  const result = await feedbackInSitting(id, line);
  if (!result.ok) return refused(result.reason);
  return NextResponse.json({ ok: true, feedback: result.feedback });
}
