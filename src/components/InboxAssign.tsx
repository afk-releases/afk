"use client";

import type { LeanInboxItem } from "@/lib/domain/activity";
import { assignKeyOf, ownerScopeOf } from "@/lib/domain/activity";
import type { Actor, RoleScope } from "@/lib/domain/jobs";
import { seenLine } from "@/lib/inbox-format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { AssignPress, useKeptOwner } from "./OwnerLine";
import { PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import { useWrite } from "./useWrite";

/**
 * Assign… at the foot of an approval's, an ask's or any other pane with no
 * owner to change (AFK-13841, AFK-13843): it records whose the item is, so
 * it reaches that person's Yours and pushes them, while anyone it waits on
 * can still act on it. The line beside it names whom it is assigned to,
 * from afk's answer at once and then the Inbox's own read, or who it waits
 * on. For anyone who steers at the item's scope; on a question, a stuck
 * session or what only an account's holder can do, nothing.
 */
export default function InboxAssign({ item, hidden = false }: { item: LeanInboxItem; /** A pane left open after its item stopped waiting on the reader. */ hidden?: boolean }) {
  const key = assignKeyOf(item, item.to?.kind);
  if (!key || hidden) return null;
  return item.settled ? null : <AssignFoot item={item} assignKey={key} />;
}

/**
 * The foot itself, as the design draws it (AFK-13843): the faces of those it
 * waits on, then whom it is assigned to, or who it waits on, who of them has
 * seen it and how long it has waited, and Assign… at the right.
 */
function AssignFoot({ item, assignKey }: { item: LeanInboxItem; assignKey: string }) {
  const scope = ownerScopeOf(item) ?? { kind: "all" as const };
  const url = `/api/inbox/assigned?scope=${encodeURIComponent(scopeParam(scope))}`;
  const send = useWrite("PATCH", url, scope);
  const you = useYou();
  const { shown, keep } = useKeptOwner(item.to?.assigned?.person ?? null);
  if (!send) return null;
  const faces = shown ? [shown] : (item.to?.who ?? []).slice(0, 3);
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
      {faces.length > 0 && (
        <span className="flex shrink-0 -space-x-1">
          {faces.map((p) => (
            <PersonAvatar key={p.id} name={p.name} id={p.id} size="xs" />
          ))}
        </span>
      )}
      <span className="min-w-0 flex-1">{footLine(item, shown, you?.id ?? null)}</span>
      <AssignPress
        current={shown}
        menuUrl={`${url}&key=${encodeURIComponent(assignKey)}`}
        send={send}
        body={{ key: assignKey }}
        answer="assigned"
        nobody="Nobody: back to everyone it waits on"
        onChanged={keep}
      />
    </div>
  );
}

/**
 * What the foot says (AFK-13843): "Assigned to Jo Bell by Sam Okafor. Anyone
 * it waits on can still act on it.", or "Waiting on Policy approvers: you,
 * Jo Bell. Seen by Jo Bell; waiting 2 hours."
 */
export function footLine(item: LeanInboxItem, assignee: Actor | null, youId: string | null): string {
  return assignee ? assignedLine(item, assignee, youId) : waitingLine(item, youId);
}

/** Whom it is assigned to, and by whom, "you" to the reader. */
function assignedLine(item: LeanInboxItem, assignee: Actor, youId: string | null): string {
  const by = item.to?.assigned?.person.id === assignee.id ? item.to.assigned.by : null;
  const name = (p: Actor) => (p.id === youId ? "you" : p.name);
  return `Assigned to ${name(assignee)}${by ? ` by ${name(by)}` : ""}. Anyone it waits on can still act on it.`;
}

/** Who it waits on, who of them has opened it, and how long it has waited. */
function waitingLine(item: LeanInboxItem, youId: string | null): string {
  const waiting = `waiting ${formatDistanceToNowStrict(new Date(item.at))}`;
  const seen = seenLine(item, youId);
  const head = item.why && !item.to?.assigned ? item.why : "Assigned to nobody";
  return seen ? `${head}. ${seen[0].toUpperCase()}${seen.slice(1)}; ${waiting}.` : `${head}; ${waiting}.`;
}

/** A scope as a query names it: `all`, `client:<id>` or `product:<id>`. */
function scopeParam(scope: RoleScope): string {
  return scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`;
}
