import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { assignConflict, assignMenu, fromIn, refusalFor } from "@/lib/assign";
import { assignableOf, pushAssigned, type Assignable } from "@/lib/inbox-assign";
import { notAPersonRefusal } from "@/lib/person-only";
import { parseScopeKey, sameScope } from "@/lib/roles";
import { assignInboxItem, getInboxAssignment } from "@/lib/store/bound/inbox-assignments";
import { getPerson } from "@/lib/store/bound/people";
import { outsideRequest } from "@/lib/request-note";
import { outsideCount } from "@/lib/store/connection";
import { log } from "@/lib/log";
import type { Actor } from "@/lib/domain/jobs";
import type { InboxAssignment } from "@/lib/domain/activity";

export const dynamic = "force-dynamic";

/**
 * Assign… on an approval, an ask (AFK-13841) or any other item with no
 * owner to change, its account's holder's alone excepted (AFK-13843): whose
 * it is, recorded per Inbox item and settled with it. The assignee finds it
 * in their own tab and is pushed it, while anyone it waits on can still act
 * on it. An item is named by its assign key (`assignOf`: `amendment:<id>`,
 * `held:<id>`, `ask:<todo id>`, `card:<question id>`, or another kind's Inbox
 * key) and the scope it is at, `?scope=`, which the route manifest checks
 * the reader steers at.
 */

const isKey = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The open item an assign names, at the scope the request names; a 400 or 404 where none is. */
async function found(req: Request, key: unknown): Promise<Assignable | NextResponse> {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "all");
  if (!scope || !isKey(key)) return NextResponse.json({ error: "name the item's key, and the scope it is at as ?scope=" }, { status: 400 });
  const item = await assignableOf(key);
  if (item && sameScope(item.scope, scope)) return item;
  return NextResponse.json({ error: "That item has left the Inbox, or isn't one that is assigned." }, { status: 404 });
}

/** The person an assign names, `personId`, who can act on the item, or null for nobody; an error where it names neither. */
async function assigneeIn(body: { personId?: unknown } | null, item: Assignable): Promise<{ person: Actor | null } | { error: string }> {
  const personId = body?.personId;
  if (personId === null) return { person: null };
  if (!isKey(personId)) return { error: "say personId, or null for nobody" };
  const named = await getPerson(personId);
  if (!named) return { error: "no such person" };
  const person = { id: named.id, name: named.name };
  // A kind an assign only marks goes only to someone it already reaches (AFK-13843).
  if (item.reaches && !item.reaches.includes(person.id)) return { error: `${person.name} isn't someone it waits on` };
  const refused = await refusalFor(person, item.on);
  return refused ? { error: refused } : { person };
}

/** The menu: everyone who can act on it, and whom it is assigned to now. */
export async function GET(req: Request) {
  const at = await found(req, new URL(req.url).searchParams.get("key"));
  if (at instanceof NextResponse) return at;
  const now = await getInboxAssignment(at.key);
  const menu = await assignMenu(at.on, now?.person ?? null);
  // A kind an assign only marks lists only those it already waits on (AFK-13843).
  if (!at.reaches) return NextResponse.json(menu);
  return NextResponse.json({ ...menu, heading: "People it waits on", people: menu.people.filter((p) => at.reaches!.includes(p.id)) });
}

/**
 * Assign it: `{ key, personId }`, someone who can act on it, or
 * `{ key, personId: null }` for nobody, with `from`, whom the press saw it
 * assigned to, where it says. A change made meanwhile is refused with who
 * made it. A person's press alone, never a machine's.
 */
export async function PATCH(req: Request) {
  const refused = notAPersonRefusal(req, "Assigning work");
  if (refused) return refused;
  const body = (await req.json().catch(() => null)) as { key?: unknown; personId?: unknown } | null;
  const at = await found(req, body?.key);
  if (at instanceof NextResponse) return at;
  const said = { ...fromIn(body), ...(await assigneeIn(body, at)) };
  if ("error" in said) return NextResponse.json({ error: said.error }, { status: 400 });
  const by = await actorFrom(req);
  return await answered(at, said.person, by, await assignInboxItem(at.key, { ...said, by, at: new Date().toISOString() }));
}

/**
 * afk's answer to an assign: whom it is with now, or where someone else
 * assigned it first, a 409 naming who did. The assignee hears of it at
 * once, unless they assigned it to themselves.
 */
async function answered(item: Assignable, wanted: Actor | null, by: Actor | null, result: { assignment: InboxAssignment | null; changed: boolean }) {
  const now = result.assignment?.person ?? null;
  if (!samePerson(now, wanted)) return NextResponse.json({ error: assignConflict(now, result.assignment?.by ?? null), assigned: now }, { status: 409 });
  if (result.changed && pushes(wanted, by)) pushBehind(item, wanted!.id, by);
  return NextResponse.json({ assigned: now });
}

/**
 * The assignee's push, started behind the answer (2.33, 2.44): a push
 * service that is slow or hangs never holds the person's press, which has
 * already written the assignment. A failure is logged, never thrown.
 */
function pushBehind(item: Assignable, to: string, by: Actor | null): void {
  outsideRequest(() =>
    outsideCount(() => {
      void pushAssigned(item, to, by).catch((e: unknown) => log.error("inbox-assign", `the assignee's push for ${item.key} failed`, e));
    }),
  );
}

const samePerson = (a: Actor | null, b: Actor | null) => (a?.id ?? null) === (b?.id ?? null);

/** Whether an assign pushes its assignee: always but to nobody, or to the one who pressed it. */
const pushes = (wanted: Actor | null, by: Actor | null) => wanted !== null && !samePerson(wanted, by);
