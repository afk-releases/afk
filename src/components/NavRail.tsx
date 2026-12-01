"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  ChartColumn,
  ScrollText,
  Compass,
  FileText,
  Gauge,
  Inbox,
  LayoutDashboard,
  ListOrdered,
  Rocket,
  Server,
  Route,
  Settings2,
  SquareCheckBig,
  UserRound,
} from "lucide-react";
import {
  MANAGER_LABEL,
  managersOn,
  pageAtScope,
  pageHref,
  pageOnProduct,
  scopeOfPath,
  type SidebarPage,
} from "@/lib/scope";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import Loading from "./Loading";
import { useInboxCount } from "./InboxProvider";
import { useScope } from "./ScopeProvider";
import { roleScopeOf, useSight } from "./SightProvider";
import { adminAll, meets, roleIn } from "@/lib/sight";
import Switcher from "./Switcher";
import { SidebarVersion } from "./ReleaseControl";
import { TerminalRailButton } from "./TerminalDrawer";
import { UserMenu } from "./UserMenu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";

/* ---------------------------------------------------------------------------
 * The app's root navigation above `md` (AFK-829): the switcher, then one flat
 * list of pages at its scope —
 *
 *   Overview, Inbox, Plan, Activity, Releases, Deployments, Explorations
 *   Journeys, Docs, Todos
 *   Managers: Product manager, UX manager, Tech lead, Ops manager
 *   Spend, Metrics, Settings
 *
 * and at the foot the terminal and you (AFK-978): your initials, name and
 * sign-in, opening the user menu (`UserMenu`). It replaced a tree of
 * clients over their products: the switcher says where you are, and every
 * item is that place's page, so the same click works at every scope.
 * Overview leads, since it says what the place is and how it is doing
 * (AFK-977). Settings is a page of the scope (AFK-980): it follows the
 * switcher like Overview and Docs.
 *
 * **Hidden, not greyed.** An item that doesn't exist at the scope goes: Docs
 * at All, and Journeys, Todos and the managers below product scope. A manager that is
 * off still shows at product scope, marked Off, since its page is where it
 * is switched on.
 *
 * **Only what your role reaches** (AFK-1039). A Viewer at the scope sees
 * the work pages alone: Overview, Inbox, Activity, Explorations,
 * Journeys, Docs and Todos. The managers, Spend, Metrics and Settings are for a
 * Member or Admin, and the terminal and the version for an Admin at All
 * clients.
 *
 * Inbox's count is the only badge for what needs you (AFK-685), and it counts
 * the scope. Explorations' is narrower — a conversation you are in that
 * waits on your turn — and says nothing at zero, as the Inbox's does.
 *
 * Below `md` this renders nothing — `PhoneSwitcher` is the header's title
 * there, and `TabBar` owns the bottom edge, with the rest of this list in
 * its More sheet (AFK-836).
 * The whole sidebar slides away on ⌘B — see `SidebarTrigger` in `PageHeader`.
 * ------------------------------------------------------------------------- */

export default function NavRail() {
  const pathname = usePathname();
  const page = scopeOfPath(pathname).page;
  const status = useAppStatus();
  const { scope } = useScope();
  const inbox = useInboxCount();
  const sight = useSight();
  // A Viewer reads the work pages and steers nothing (AFK-1039).
  const steers = meets(roleIn(sight, roleScopeOf(scope)), "steer");
  const ownsAll = adminAll(sight);
  const explorations = status?.explorationsWaiting ?? 0;
  const navProduct =
    scope.kind === "product" ? status?.nav.clients.flatMap((c) => c.products).find((p) => p.id === scope.id) : undefined;
  const rolesOn = navProduct?.rolesOn ?? null;
  // A product another team runs lists only what applies to it (AFK-2647).
  // Until the status says which kind it is, only what every product has (AFK-8508).
  const statusFailure = useStatusFailure();
  const kindKnown = scope.kind !== "product" || status !== null;
  const managed = kindKnown && navProduct?.managed !== false;

  const item = (key: SidebarPage, label: string, Icon: typeof Inbox, badge?: React.ReactNode) =>
    pageAtScope(key, scope) && pageOnProduct(key, managed) && (
      <SidebarMenuItem key={key}>
        <SidebarMenuButton
          isActive={page === key}
          // No `tooltip`: the harness only shows one while the sidebar is
          // collapsed, and `offcanvas` collapses it to nothing.
          render={<Link href={pageHref(key, scope)} title={label} />}
        >
          <Icon />
          <span className="truncate">{label}</span>
          {badge}
        </SidebarMenuButton>
      </SidebarMenuItem>
    );

  return (
    // Going *to* a place, so what it opens shows no back (`lib/back.ts`).
    <Sidebar collapsible="offcanvas" className="border-border" data-nav-place>
      <SidebarHeader className="gap-3">
        <span className="flex items-center gap-2 px-2" title="afk">
          <span className="text-primary text-lg leading-none">●</span>
          <span className="text-sm font-semibold tracking-tight">afk</span>
        </span>
        <Switcher page={page} />
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup className="py-0">
          <SidebarMenu>
            {item("overview", "Overview", LayoutDashboard)}
            {item("inbox", "Inbox", Inbox, <NeedingBadge count={inbox} />)}
            {item("plan", "Plan", ListOrdered)}
            {item("activity", "Activity", Activity)}
            {item("releases", "Releases", Rocket)}
            {item("deployments", "Deployments", Server)}
            {item("explorations", "Explorations", Compass, <NeedingBadge count={explorations} />)}
          </SidebarMenu>
        </SidebarGroup>
        {/* Docs at a client or a product, Journeys and Todos at a product
            (AFK-1856): nothing at All. Journeys wears the Route mark a
            journey's ref wears (AFK-3379). */}
        {scope.kind !== "all" && (
          <SidebarGroup className="border-t border-sidebar-border">
            <SidebarMenu>
              {item("journeys", "Journeys", Route)}
              {item("docs", "Docs", FileText)}
              {item("todos", "Todos", SquareCheckBig)}
            </SidebarMenu>
          </SidebarGroup>
        )}
        {scope.kind === "product" && steers && (
          <SidebarGroup className="border-t border-sidebar-border">
            <SidebarGroupLabel>Managers</SidebarGroupLabel>
            {!kindKnown && <Loading failure={statusFailure} name="afk's status" className="px-2 text-xs" />}
            <SidebarMenu>
              {kindKnown && managersOn(managed).map(({ page: key, job }) =>
                item(
                  key,
                  MANAGER_LABEL[key],
                  UserRound,
                  rolesOn && !rolesOn.includes(job) ? (
                    <span className="ml-auto shrink-0 rounded-full border border-border px-1.5 text-2xs text-muted-foreground">
                      Off
                    </span>
                  ) : undefined,
                ),
              )}
            </SidebarMenu>
          </SidebarGroup>
        )}
        {steers && (
          <SidebarGroup className="border-t border-sidebar-border">
            <SidebarMenu>
              {item("spend", "Spend", Gauge)}
              {item("metrics", "Metrics", ChartColumn)}
              {item("audit", "Audit", ScrollText)}
              {item("settings", "Settings", Settings2)}
            </SidebarMenu>
          </SidebarGroup>
        )}
      </SidebarContent>

      {/* The foot is the terminal and you, at every width; the version
          string above them shows only between `md` and `lg`, where the
          status bar is not. */}
      <SidebarFooter>
        {ownsAll && <SidebarVersion className="lg:hidden" />}
        {/* The way into the terminal drawer: not a page, so not an item.
            `lg` and up only — there is no drawer below. An Admin at All
            clients' alone (AFK-1039). */}
        {ownsAll && <TerminalRailButton />}
        <UserMenu />
      </SidebarFooter>
    </Sidebar>
  );
}

/** A row's count of what waits on you; nothing at zero. */
function NeedingBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return <span className="ml-auto shrink-0 text-2xs text-warning">{count}</span>;
}
