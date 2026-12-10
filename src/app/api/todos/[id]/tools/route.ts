import { NextResponse } from "next/server";
import { getTodo, setTodoToolsByCommand, todoToolsByCommand } from "@/lib/store/bound/products";
import { byPersonIf } from "@/lib/domain/todos";
import { actorFrom } from "@/lib/actor";
import { noteSettingWrite } from "@/lib/people";
import { notAPersonRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * How a todo's Dos reach afk's tools (AFK-7507): the todo page's Tools row.
 *
 * GET answers `{ toolsByCommand }`: true where its Dos reach them as a shell
 * command, `afk-tool`, on any account, and false where they take what their
 * account gives. The todo's Verify always takes what its own account gives.
 *
 * PATCH `{ toolsByCommand }` sets it. Only a person's press: the route
 * manifest asks for an Admin at All clients, and the route refuses every
 * session, driver and machine token. Proof session, a proof's steps on
 * staging's fixture board, presses it too, on a todo of a product it is
 * Admin of, which the manifest's `fixture` rule holds (AFK-13307). Each
 * write is in `setting_writes` with the person and the time. A Do already running keeps the way it started,
 * revives included; the next Do started takes the setting.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const toolsByCommand = await todoToolsByCommand(id);
  if (toolsByCommand === null) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ toolsByCommand });
}

export async function PATCH(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Changing how the Dos on a todo reach afk's tools");
  if (refused) return refused;
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => null)) as { toolsByCommand?: unknown } | null;
  const wanted = body?.toolsByCommand;
  if (typeof wanted !== "boolean") {
    return NextResponse.json({ error: "send { toolsByCommand }: true for a shell command, false for the account's way" }, { status: 400 });
  }
  const now = await setTodoToolsByCommand(byPersonIf(await actorFrom(req)), todo.id, wanted);
  await noteSettingWrite(req, `product:${todo.productId}`, "todo.tools", { todo: todo.ref, toolsByCommand: wanted });
  return NextResponse.json({ toolsByCommand: now ?? wanted });
}
