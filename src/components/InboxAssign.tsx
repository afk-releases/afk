"use client";

import type { LeanInboxItem } from "@/lib/domain/activity";
import { assignKeyOf, ownerScopeOf } from "@/lib/domain/activity";
import type { RoleScope } from "@/lib/domain/jobs";
import { AssignPress, useKeptOwner } from "./OwnerLine";
import { useWrite } from "./useWrite";

/**
 * Assign… at the foot of an approval's or an ask's pane (AFK-13841): it
 * records whose the item is, so it reaches that person's own tab and pushes
 * them, while anyone in its group can still press it. The line beside it
 * names whom it is assigned to, from afk's answer at once and then the
 * Inbox's own read. For anyone who steers at the item's scope; on any other
 * item, nothing.
 */
export default function InboxAssign({ item, hidden = false }: { item: LeanInboxItem; /** A pane left open after its item stopped waiting on the reader. */ hidden?: boolean }) {
  const key = assignKeyOf(item, item.to?.kind);
  if (!key || hidden) return null;
  return item.settled ? null : <AssignFoot item={item} assignKey={key} />;
}

/** The foot itself, for an item that is assigned and still waits. */
function AssignFoot({ item, assignKey }: { item: LeanInboxItem; assignKey: string }) {
  const scope = ownerScopeOf(item) ?? { kind: "all" as const };
  const url = `/api/inbox/assigned?scope=${encodeURIComponent(scopeParam(scope))}`;
  const send = useWrite("PATCH", url, scope);
  const { shown, keep } = useKeptOwner(item.to?.assigned?.person ?? null);
  if (!send) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">{shown ? `Assigned to ${shown.name}. Anyone who can act on it still can.` : "Assigned to nobody."}</span>
      <AssignPress
        current={shown}
        menuUrl={`${url}&key=${encodeURIComponent(assignKey)}`}
        send={send}
        body={{ key: assignKey }}
        answer="assigned"
        nobody="Nobody: back to everyone who can act on it"
        onChanged={keep}
      />
    </div>
  );
}

/** A scope as a query names it: `all`, `client:<id>` or `product:<id>`. */
function scopeParam(scope: RoleScope): string {
  return scope.kind === "all" ? "all" : `${scope.kind}:${scope.id}`;
}
