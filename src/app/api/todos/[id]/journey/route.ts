import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { readJourney } from "@/lib/todo-journey";
import { readRoute } from "@/lib/read-memo";
import { personFrom, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * What a todo's journey line reads beside the todo itself (AFK-1663): its
 * Do sessions, its landings, where each thing released its change touched
 * has got to, and where the Roadmap projects it starts (`todo-journey.ts`).
 */
export const GET = readRoute(async (req: Request, { params }: Params) => {
  // Before the todo is read: the journey says it read nothing later (AFK-3494).
  const lookAt = new Date().toISOString();
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  // Who reads it, so a hold addressed to a group says whether it is theirs (AFK-13961).
  const journey = await readJourney(todo, undefined, lookAt, personIdOf(personFrom(req)));
  if (!journey) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(journey);
});
