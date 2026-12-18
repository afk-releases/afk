"use client";

import { useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  ChartColumn,
  Compass,
  Ellipsis,
  FileText,
  Gauge,
  Inbox,
  LayoutDashboard,
  ListOrdered,
  Rocket,
  Server,
  Route,
  ScrollText,
  Settings2,
  SquareCheckBig,
  UserRound,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  MANAGER_LABEL,
  managersOn,
  pageHref,
  pageOnProduct,
  scopeOfPath,
  type ScopedPage,
  type SidebarPage,
} from "@/lib/scope";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { releaseDot, releaseDotName, useRelease } from "./ReleaseControl";
import Loading from "./Loading";
import { useInboxCount } from "./InboxProvider";
import { useScope } from "./ScopeProvider";
import { roleScopeOf, useSight } from "./SightProvider";
import { useNavPlace } from "./useNavPlace";
import { meets, roleIn } from "@/lib/sight";
import { SheetGrip } from "./SheetGrip";
import { SignOut, YouRow, YouSheet } from "./UserMenu";
import { useYou } from "./you-context";
// Installed with the first client chunk every page loads, so each history
// entry carries its id from the first commit on (AFK-984).
import "@/lib/back";

/* ---------------------------------------------------------------------------
 * The app's navigation below `md`: a tab bar on the bottom edge (AFK-836).
 *
 * Width is the scarce axis on a phone and height is not, and the thumb is
 * already down there. `sidebar`'s own drawer fallback would cost a tap and
 * move the target to the far corner, so `NavRail` simply does not render
 * here and this does, with the switcher as the page header's title
 * (`PhoneSwitcher`).
 *
 * **Five tabs**: Inbox, Plan, Activity, Explore — the four pages you work
 * in, at the switcher's scope, Plan taking Backlog's tab when Up next on
 * Activity replaced it (AFK-3593) — and More, a sheet headed by you (AFK-978),
 * which opens your own sheet, over the rest of the desk sidebar at that
 * scope, in its order and under the same hide rules: Overview, Docs,
 * Todos, the managers, Spend, Metrics, Audit and Settings. Clients and
 * Settings left the bar when the flat sidebar replaced the tree (AFK-828):
 * Clients is Overview at All now, in More with Settings.
 *
 * Inbox is first (AFK-685): its count is the scope's, the bar's one badge.
 * The green dot a ready demo put on Clients went with Clients: a ready demo
 * is its Demo chip on the switcher's row and its Inbox item. A newer build,
 * one installing or one that failed is still a dot (AFK-159), on More and on
 * Settings inside it, since a phone shows no version string anywhere.
 *
 * Each tab shares the width up to `w-16` and never goes under 44pt: 64pt on
 * a 320pt phone.
 * ------------------------------------------------------------------------- */

type Tab = { page: ScopedPage | "plan"; label: string; icon: LucideIcon };

const TABS: Tab[] = [
  { page: "inbox", label: "Inbox", icon: Inbox },
  { page: "plan", label: "Plan", icon: ListOrdered },
  { page: "activity", label: "Activity", icon: Activity },
  { page: "explorations", label: "Explore", icon: Compass },
];


/** The tabs at a client reached only through its products (AFK-14294): Inbox, and Plan, whose page there lists its products to pick. */
const UNDER_CLIENT_TABS: readonly Tab["page"][] = ["inbox", "plan"];

const TAB_CLASS = "flex min-h-11 min-w-11 max-w-16 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-0.5 py-1.5";

export default function TabBar() {
  const pathname = usePathname();
  // The scope the path names (AFK-829), so every tab keeps it from page to page.
  const { scope } = useScope();
  const here = scopeOfPath(pathname).page;
  const inbox = useInboxCount();
  const release = useRelease();
  const dot = releaseDot(release);
  const dotName = releaseDotName(release) ?? undefined;
  const [more, setMore] = useState(false);
  // More opens above the bar, which stays in reach over its backdrop, as on
  // the canvas: another tab is one tap from it, and More shuts it again.
  const bar = useRef<HTMLElement>(null);
  const [barHeight, setBarHeight] = useState(0);
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setBarHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // A product another team runs has no Plan or Activity (AFK-2647); until the status says which kind it is, only the tabs every product has (AFK-8508).
  // At a client reached only through its products, Inbox and Plan, and More holding Teams (AFK-14294, UX manager AFK-14301).
  // A Guest and nothing more, Inbox alone, and More holding them and Sign out (AFK-14304).
  const { managed, onlyAtProducts, onlyGuest } = useNavPlace();
  const tabs = TABS.filter((t) => (onlyGuest ? t.page === "inbox" : pageOnProduct(t.page, managed) && (!onlyAtProducts || UNDER_CLIENT_TABS.includes(t.page))));
  // More is lit over any page it holds, and while it is open.
  const inMore = here !== null && !tabs.some((t) => t.page === here);

  return (
    <Sheet open={more} onOpenChange={setMore}>
      <nav
        ref={bar}
        // Going *to* a place, so what it opens shows no back (`lib/back.ts`).
        data-nav-place
        aria-label="Main"
        // No horizontal padding: the tabs share 320pt on the narrowest phone.
        // `justify-around` still spaces them wherever there is room.
        className={`shrink-0 border-border flex w-full flex-row items-center justify-around
          border-t pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom))] md:hidden ${
          more ? "relative z-[60] bg-background" : ""
        }`}
      >
        {tabs.map((tab) => {
          const active = here === tab.page && !more;
          return (
            <Link
              key={tab.page}
              href={pageHref(tab.page, scope)}
              onClick={() => setMore(false)}
              title={tab.label}
              aria-current={active ? "page" : undefined}
              className={`${TAB_CLASS} ${
                active ? "text-primary bg-primary-soft" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab.page === "inbox" && inbox > 0 ? (
                <span className="relative">
                  <tab.icon className="size-5" />
                  <span
                    aria-label={`${inbox} in your Inbox`}
                    className="absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-warning px-1 text-3xs font-semibold text-primary-foreground ring-2 ring-background"
                  >
                    {inbox}
                  </span>
                </span>
              ) : (
                <tab.icon className="size-5" />
              )}
              <span className="max-w-full truncate text-3xs leading-none">{tab.label}</span>
            </Link>
          );
        })}
        <SheetTrigger
          title="More"
          data-usage="Open More"
          aria-current={inMore && !more ? "page" : undefined}
          className={`${TAB_CLASS} ${
            inMore || more ? "text-primary bg-primary-soft" : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <span className="relative">
            <Ellipsis className="size-5" />
            {dot && (
              <span
                role="img"
                aria-label={dotName}
                className={`absolute -top-0.5 -right-1 size-2 rounded-full ring-2 ring-background ${dot}`}
              />
            )}
          </span>
          <span className="max-w-full truncate text-3xs leading-none">More</span>
        </SheetTrigger>
      </nav>
      <MoreSheet open={more} here={here} dot={dot} dotName={dotName} bottom={barHeight} onGo={() => setMore(false)} />
    </Sheet>
  );
}

/**
 * More (AFK-836): you at the top, then the desk sidebar's other items at the
 * switcher's scope, hidden where they are hidden there — Docs at All,
 * Journeys, Todos and the managers below product scope — with a manager that is off marked
 * Off, since its page is where it is switched on. Tapping you turns the
 * sheet into your own (AFK-978); it is More again the next time it opens.
 */
function MoreSheet({
  open,
  here,
  dot,
  dotName,
  bottom,
  onGo,
}: {
  open: boolean;
  here: SidebarPage | null;
  dot: string | null;
  /** What the dot says to a screen reader (`releaseDotName`). */
  dotName: string | undefined;
  /** The tab bar's height, which the sheet sits on. */
  bottom: number;
  onGo: () => void;
}) {
  const { scope, statusFailure, kindKnown, managed, rolesOn, shows, onlyGuest } = useNavPlace();
  const you = useYou();
  // A Viewer's More holds the work pages alone (AFK-1039), as the sidebar does.
  const steers = meets(roleIn(useSight(), roleScopeOf(scope)), "steer");
  const [yours, setYours] = useState(false);
  // Shut, it forgets it was showing yours.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) setYours(false);
  }

  const item = (page: SidebarPage, label: string, Icon: LucideIcon, trail?: React.ReactNode) =>
    shows(page) && (
      <Link
        key={page}
        href={pageHref(page, scope)}
        onClick={onGo}
        aria-current={here === page ? "page" : undefined}
        className={`flex min-h-11 shrink-0 items-center gap-3 rounded-lg px-2.5 text-sm ${
          here === page ? "bg-primary-soft text-primary" : "hover:bg-muted"
        }`}
      >
        <Icon className={`size-[18px] shrink-0 ${here === page ? "" : "text-muted-foreground"}`} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {trail}
      </Link>
    );

  const pages = (
    <>
      <div className="mt-1 flex shrink-0 flex-col gap-0.5 border-t border-border pt-2">
        {item("overview", "Overview", LayoutDashboard)}
        {item("releases", "Releases", Rocket)}
        {item("deployments", "Deployments", Server)}
        {item("journeys", "Journeys", Route)}
        {item("docs", "Docs", FileText)}
        {item("teams", "Teams", Users)}
        {item("todos", "Todos", SquareCheckBig)}
      </div>
      {scope.kind === "product" && steers && (
        <div className="mt-1 flex shrink-0 flex-col gap-0.5 border-t border-border pt-2">
          <span className="px-2.5 pb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            Managers
          </span>
          {!kindKnown && <Loading failure={statusFailure} name="afk's status" className="px-2.5 text-xs" />}
          {kindKnown && managersOn(managed).map(({ page, job }) =>
            item(
              page,
              MANAGER_LABEL[page],
              UserRound,
              rolesOn && !rolesOn.includes(job) ? (
                <span className="shrink-0 rounded-full border border-border px-1.5 text-2xs text-muted-foreground">
                  Off
                </span>
              ) : undefined,
            ),
          )}
        </div>
      )}
      {steers && (
      <div className="mt-1 flex shrink-0 flex-col gap-0.5 border-t border-border pt-2">
        {item("spend", "Spend", Gauge)}
        {item("metrics", "Metrics", ChartColumn)}
        {item("audit", "Audit", ScrollText)}
        {item(
          "settings",
          "Settings",
          Settings2,
          dot ? <span role="img" aria-label={dotName} className={`size-2 shrink-0 rounded-full ${dot}`} /> : undefined,
        )}
      </div>
      )}
    </>
  );

  return (
    <SheetContent
      side="bottom"
      showCloseButton={false}
      data-nav-place
      style={{ bottom, maxHeight: `calc(100dvh - 3.5rem - ${bottom}px)` }}
      className="gap-0.5 overflow-y-auto rounded-t-2xl px-3 pt-2 pb-3"
    >
      <SheetGrip />
      <SheetTitle className="sr-only">{yours ? "You" : "More"}</SheetTitle>
      {yours ? (
        <YouSheet />
      ) : (
        <>
          <YouRow onOpen={() => setYours(true)} />
          {onlyGuest ? (
            // A Guest's More holds them and Sign out, a level up from their own sheet since no page sits beside it (AFK-14304).
            you?.signOut && (
              <div className="mt-1 flex shrink-0 flex-col border-t border-border pt-2">
                <SignOut href={you.signOut} personId={you.id} className="flex min-h-11 items-center gap-3 rounded-lg px-2.5 text-sm hover:bg-muted" />
              </div>
            )
          ) : (
            pages
          )}
        </>
      )}
    </SheetContent>
  );
}
