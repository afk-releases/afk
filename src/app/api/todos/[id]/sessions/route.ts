import { NextResponse } from "next/server";
import { unmanagedRefusal } from "@/lib/unmanaged";
import { isKillSwitchRefused } from "@/lib/kill-switch-refused";
import { isReviveHeld } from "@/lib/revive-hold";
import { needsOf } from "@/lib/store/bound/needs";
import { getProduct, getTodo } from "@/lib/store/bound/products";
import { todoSessionsPage } from "@/lib/session-pages";
import { holdRefusal } from "@/lib/holds";
import { heldBy, sayNeeds } from "@/lib/needs";
import { sessionStarts } from "@/lib/session-starts";
import { DoRefused } from "@/lib/reach-run";
import { liveStatus } from "@/lib/live-status";
import { todoAccountHold } from "@/lib/account-holds";
import { withSessionSpend } from "@/lib/spend-figure";
import { parseEffort } from "@/lib/domain/effort";
import { TODO_SESSION_MODES } from "@/lib/domain/jobs";
import { type TodoSessionMode } from "@/lib/domain/sessions";
import { readRoute } from "@/lib/read-memo";
import { actorFrom } from "@/lib/actor";

/**
 * Sessions on one todo.
 *
 * The slug is `[id]` to match the sibling route beside it — Next refuses two
 * different slug names on one dynamic path segment — but `getTodo` takes an
 * id or a ref, so the board can keep speaking TODO-100 and `createSession`
 * normalises it to the uuid on the way into the store.
 *
 * POST takes no prompt: a todo session's assignment is the todo, and the
 * platform writes the one line that starts it. That is what makes Do an
 * action rather than a composer someone has to type into. It takes a `mode`
 * instead — which of the todo's jobs to start, and `do` is the only one
 * since AFK-661 retired Chat. So a prompt never arrives here, and this route
 * stays one button-press wide.
 */
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export const GET = readRoute(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // The latest page, and older ones by `before=` (AFK-724), with its Verify
  // rounds' sessions beside the Do's (AFK-2289), and its landings (AFK-10697).
  const page = await todoSessionsPage(todo, new URL(req.url).searchParams);
  return NextResponse.json({
    sessions: await withSessionSpend(await liveStatus.withLiveStatus(page.sessions), { todoId: todo.id }),
    more: page.more,
    ...(page.landings ? { landings: page.landings } : {}),
  });
});

export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (todo.state === "closed") {
    return NextResponse.json(
      { error: `${todo.ref} is closed — reopen it before doing it` },
      { status: 409 },
    );
  }
  // A product afk doesn't manage has no Dos (AFK-2647): no override starts one.
  const product = await getProduct(todo.productId);
  const unmanaged = product ? unmanagedRefusal(product, "starts work on its todos") : null;
  if (unmanaged) return NextResponse.json({ error: unmanaged, unmanaged: true }, { status: 409 });
  const body = await req.json().catch(() => ({}));
  const model = typeof body.model === "string" && body.model ? body.model : undefined;
  // Which job — Do is the default, and what every todo session was before
  // there was a second mode. Rejected rather than coerced: a typo that
  // silently started the wrong kind of session would only show up in what the
  // session went on to do.
  const mode = body.mode ?? "do";
  if (!isTodoSessionMode(mode)) {
    return NextResponse.json(
      { error: `unknown mode "${mode}" — one of ${TODO_SESSION_MODES.join(", ")}` },
      { status: 400 },
    );
  }
  const effort = parseEffort(body.effort);
  if (effort === "bad") {
    return NextResponse.json({ error: "malformed effort" }, { status: 400 });
  }
  // A Do on a todo whose needs are not all done is Start anyway, and only
  // that: the pane greys Start and offers the override by name, so a request
  // that does not say `despiteNeeds` is refused here, which is what makes every
  // way of pressing Start agree (AFK-170).
  // A hold is never a Do's (AFK-525): an ask waits on the user's own act and
  // a trust todo on the sitting, so no override starts one.
  const hold = holdRefusal(todo);
  if (hold) {
    return NextResponse.json({ error: hold, hold: todo.hold }, { status: 409 });
  }
  // A subscription serves only its holder (AFK-1053): no Start runs
  // someone else's work on it, and no override does either.
  const accountHeld = await todoAccountHold(todo);
  if (accountHeld) {
    return NextResponse.json(
      {
        error: `${todo.ref} ${accountHeld} — Ready it, and it starts once the client's account serves its owner or it's reassigned to the holder`,
        accountHeld: true,
      },
      { status: 409 },
    );
  }
  // A press that read Revive (AFK-11146) is held by no need, as Start on a
  // parked card is not (AFK-1921): where its Do can't be resumed after all,
  // the start refuses on unmet needs itself rather than start past them.
  const revive = body.revive === true && body.fresh !== true;
  if (body.despiteNeeds !== true && !revive) {
    const unmet = heldBy(todo, (await needsOf(todo.id)).needs);
    if (unmet.length > 0) {
      return NextResponse.json(
        {
          error: `${todo.ref} needs ${sayNeeds(unmet)} done first — cut the need, or start it anyway`,
          unmetNeeds: unmet.map((need) => need.ref),
        },
        { status: 409 },
      );
    }
  }
  // Two presses of Start at once (a double click, two tabs, a sweep tick),
  // or a Start on a todo whose Do is live (AFK-800): the manager refuses the
  // second, which is a conflict to say, not a server fault (AFK-654).
  // `fresh` is ⋯'s Start a fresh Do, which revives nothing; `unresumed` says
  // a pressed Revive found its Do couldn't be resumed, and started a fresh one.
  let unresumed = false;
  try {
    const session = await sessionStarts.startTodoSession(todo.id, model, mode, effort, {
      by: await actorFrom(req),
      ...(body.fresh === true ? { fresh: true } : {}),
      ...(revive ? { ifUnresumed: () => (unresumed = true), despiteNeeds: body.despiteNeeds === true } : {}),
    });
    return NextResponse.json({ id: session.id, ...(unresumed ? { unresumed: true } : {}) }, { status: 201 });
  } catch (e) {
    if (e instanceof DoRefused || isKillSwitchRefused(e) || isReviveHeld(e)) return NextResponse.json({ error: (e as Error).message }, { status: 409 });
    throw e;
  }
}

function isTodoSessionMode(value: unknown): value is TodoSessionMode {
  return TODO_SESSION_MODES.includes(value as TodoSessionMode);
}
