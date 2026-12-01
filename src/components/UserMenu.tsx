"use client";

import { useState, type ReactNode } from "react";
import { ChevronRight, ChevronsUpDown, LogOut } from "lucide-react";
import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import { clearPersonDrafts } from "@/lib/drafts";
import { ROLE_OR_GROUP_LABEL } from "@/lib/domain/delivery-chains";
import type { YourRoles } from "@/lib/people-view";
import type { You } from "@/lib/you";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useSidebarShut } from "@/components/ui/sidebar";
import { PushToggle } from "./SessionsList";
import { initialsOf, PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";

/* ---------------------------------------------------------------------------
 * You (AFK-978): what belongs to a person or to this device, rather than to
 * a place. The desk sidebar's foot is you — your initials, name and sign-in —
 * opening a menu with this device's notifications and, on a hub, Sign out.
 * On a phone the same row heads More and opens your own sheet.
 *
 * Who you are is read on the server once per page (`whoYouAre`, `you.ts`)
 * and handed down, so the row paints with the page rather than after a
 * fetch. Beneath you, the roles you hold (AFK-1037) and where they came
 * from. The avatar is the shared one (`PersonAvatar`, AFK-1036), on your
 * own colour; its initials are drawn in place, and nothing is fetched.
 * ------------------------------------------------------------------------- */

export { initialsOf };

/** You, on your own colour (AFK-1036): the shared avatar, picked by your person's id. */
function Avatar({ you, size = "md" }: { you: You; size?: "md" | "lg" | "xl" }) {
  return <PersonAvatar name={you.name} id={you.id} size={size} />;
}

/** Your name over your sign-in, truncating, as the foot, the menu and More's row all show it. */
function Lines({ you, strong }: { you: You; strong?: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col text-left">
      <span className={`truncate text-sm ${strong ? "font-medium" : ""}`}>{you.name}</span>
      <span className="truncate text-2xs text-muted-foreground">{you.signIn}</span>
    </span>
  );
}

/** Where your roles came from, under the list: when the provider last said so, or that a Mac is one person. */
export function rolesCaption(roles: YourRoles): string {
  if (roles.from === "mac") return "The one person on this Mac.";
  if (roles.from === "provider" && roles.readAt) {
    const at = new Date(roles.readAt);
    return `From ${roles.provider ?? "your provider"}, as of your sign-in at ${format(at, isToday(at) ? "HH:mm" : "d MMM, HH:mm")}.`;
  }
  if (roles.from === "chart") return "From the hub's chart.";
  return "Given in afk.";
}

/** Your roles (AFK-1037): each role and approver group once, with where it's held. */
function YourRolesList({ roles, className = "" }: { roles: YourRoles; className?: string }) {
  return (
    <div className={className} aria-label="Your roles">
      <p className="px-2 pb-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">Your roles</p>
      {roles.roles.length === 0 ? (
        <p className="px-2 py-1 text-sm text-muted-foreground">None yet.</p>
      ) : (
        <ul>
          {roles.roles.map((r) => (
            <li key={`${r.role} ${r.scope}`} className="flex items-baseline gap-2 px-2 py-1 text-sm">
              <span>{ROLE_OR_GROUP_LABEL[r.role]}</span>
              <span className="ml-auto truncate text-2xs text-muted-foreground">{r.scope}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="px-2 pt-1 text-2xs text-muted-foreground">{rolesCaption(roles)}</p>
    </div>
  );
}

/** How long Sign out waits on the drafts' files going before it leaves anyway. */
export const SIGN_OUT_CLEAR_MS = 1000;

/** The whole-page navigation Sign out ends in: a port, since jsdom navigates nowhere. */
export const leave = { to: (href: string) => window.location.assign(href) };

/**
 * Sign out, on a hub: the door's logout path, a whole-page navigation since
 * the door, not afk, answers it. The person's drafts go first (AFK-3092), the
 * files' asynchronous delete waited on for at most `SIGN_OUT_CLEAR_MS`, so
 * the page never unloads with them still kept.
 */
export function SignOut({ href, className, personId }: { href: string; className: string; personId: string | null }) {
  return (
    <a
      href={href}
      className={className}
      onClick={(e) => {
        if (!personId) return;
        e.preventDefault();
        void Promise.race([
          clearPersonDrafts(personId),
          new Promise((resolve) => setTimeout(resolve, SIGN_OUT_CLEAR_MS)),
        ]).then(() => leave.to(href));
      }}
    >
      <LogOut className="size-4 shrink-0 text-muted-foreground" />
      <span>Sign out</span>
    </a>
  );
}

/** The desk sidebar's foot: you, opening the user menu above it. */
export function UserMenu() {
  const you = useYou();
  const [open, setOpen] = useState(false);
  useSidebarShut(() => setOpen(false));
  if (!you) return null;
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-usage="Open the user menu"
          className="flex w-full items-center gap-2.5 rounded-md p-2 text-left outline-hidden hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring data-popup-open:bg-sidebar-accent"
        >
          <Avatar you={you} />
          <Lines you={you} strong />
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
        </PopoverTrigger>
        {/* Navigating by place, as the sidebar it opens from (AFK-984). */}
        <PopoverContent side="top" align="start" className="w-68 gap-0 p-0" aria-label={you.name} data-nav-place>
          <div className="flex items-center gap-2.5 p-3">
            <Avatar you={you} size="lg" />
            <Lines you={you} strong />
          </div>
          {you.roles && <YourRolesList roles={you.roles} className="border-t border-border p-2" />}
          <div className="border-t border-border p-3">
            <PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />
          </div>
          {you.signOut && (
            <div className="border-t border-border p-1">
              <SignOut href={you.signOut} personId={you.id} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted" />
            </div>
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}

/** More's first row on a phone: you, opening your own sheet. */
export function YouRow({ onOpen }: { onOpen: () => void }) {
  const you = useYou();
  if (!you) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      data-usage="Open your own sheet"
      className="flex min-h-14 shrink-0 items-center gap-3 rounded-lg px-2.5 text-left hover:bg-muted"
    >
      <Avatar you={you} size="lg" />
      <Lines you={you} strong />
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

/** Your own sheet on a phone: who you are signed in as, this phone's notifications, and Sign out on a hub. */
export function YouSheet() {
  const you = useYou();
  if (!you) return null;
  return (
    <>
        <div className="flex flex-col items-center gap-1.5 pt-2 pb-4">
          <Avatar you={you} size="xl" />
          <h2 className="text-base font-semibold">{you.name}</h2>
          <span className="text-xs text-muted-foreground">{you.signIn}</span>
        </div>
        {you.roles && <YourRolesList roles={you.roles} className="mb-3 rounded-lg border border-border p-2" />}
        <div className="flex flex-col rounded-lg border border-border">
          <PushToggle label="Notifications on this phone" caption="A push when something needs you." className="px-3 py-2" />
          {you.signOut && (
            <SignOut
              href={you.signOut}
              personId={you.id}
              className="flex min-h-11 items-center gap-2.5 border-t border-border px-3 text-sm hover:bg-muted"
            />
          )}
        </div>
      </>
  );
}
