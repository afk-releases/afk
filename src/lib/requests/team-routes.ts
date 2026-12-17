import { NextResponse } from "next/server";
import { PressRefused } from "./team-press";

/** A press's answer (AFK-14296): what it did, or its refusal with afk's words and status. Anything else is thrown on. */
export async function pressAnswer(press: () => Promise<unknown>, status = 200): Promise<Response> {
  try {
    return NextResponse.json(await press(), { status });
  } catch (e) {
    if (e instanceof PressRefused) return NextResponse.json({ error: e.message }, { status: e.status });
    throw e;
  }
}
