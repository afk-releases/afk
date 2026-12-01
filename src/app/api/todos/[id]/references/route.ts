import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { referencesFor } from "@/lib/todo-references";
import { readRoute } from "@/lib/read-memo";
import { referencesFor as referencesSeen } from "@/lib/ref-sight";

/**
 * What points at one todo: the todos and documents that name it, and the
 * sessions, commits and pull requests that happened because of it.
 *
 * The slug is `[id]` to match the siblings beside it — Next refuses two
 * different slug names on one dynamic path segment — but `getTodo` takes an
 * id or a ref, so the board keeps speaking AFK-7.
 *
 * It answers immediately whatever state the product's scan is in: an index
 * still being built comes back as `scan: "running"` with the store-backed
 * half already filled, which is the pane's drawn first state rather than a
 * spinner. Blocking here would leave that row dead and let a hung `gh` hold
 * up rows already in hand.
 *
 * Memoised (AFK-784, ADR 0062): its reads are the store, the live map and
 * the repo index, whose refresh nudges by hand when it moves the index. So a
 * nudge from an unrelated write is a 304 with no statement, where it used to
 * rescan every todo and document for the ref.
 *
 * `?landings=1` adds the todo's landings to Work (AFK-4952). Only this
 * release's pane asks, so a tab on the release before, whose rows know no
 * landing kind, keeps the answer it knows (Verification standard 2.5).
 */
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json(await referencesFor(todo, { landings: new URL(req.url).searchParams.get("landings") === "1" }));
}, { memo: true, sight: referencesSeen });
