"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Check, ChevronsUpDown, LayoutGrid, Plus, Search } from "lucide-react";
import type { NavTree } from "@/lib/domain/chrome-status";
import { ALL, pageHref, pageOnProduct, scopeOfPath, switcherCounts, type Scope, type SidebarPage } from "@/lib/scope";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useSidebarShut } from "@/components/ui/sidebar";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import NewClientDialog from "./NewClientDialog";
import { sameScope, useScope } from "./ScopeProvider";
import { useAppStatus, useStatusRefresh } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { useSight } from "./SightProvider";
import Loading from "./Loading";
import { useWrite } from "./useWrite";
import { guestAt, readsUnder, seesAll } from "@/lib/sight";
import { SheetGrip } from "./SheetGrip";

/**
 * The switcher at the top of the sidebar (AFK-829): All, then each client
 * with its live products under it, then New client…. Picking one keeps you
 * on the page you are on, at the new scope — its path, or the page that
 * says it isn't at that scope. After Stripe's account switcher and
 * a client product's venue switcher.
 *
 * Each row counts what in the Inbox is its own: a product its items, a
 * client its products' total, All everything, those with no product
 * included. The button shows no count (the user's call: they ignore every
 * product but one on purpose while it changes underneath them). A ready
 * demo's chip sits on its product's row, where the old tree had it.
 *
 * Below `md` the same list is a sheet, opened from the page header's title
 * (`PhoneSwitcher`, AFK-836).
 *
 * **Only your scopes** (AFK-1039). The tree is the status read's, already
 * cut to the products you hold; All clients is offered only with a role
 * there, a client to anyone with a role at it or at any of its products
 * (AFK-14294; otherwise its name only heads its products), and New client…
 * only to an Admin at All clients.
 */
const EMPTY_NAV: NavTree = { clients: [] };

export default function Switcher({ page }: { page: SidebarPage | null }) {
  const { scope } = useScope();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  useSidebarShut(() => setOpen(false));

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        {/* Named by the scope it shows, owner then name (AFK-2088), so saying
            what is on it presses it; what it opens is named for what it does. */}
        <PopoverTrigger
          data-usage="Open the switcher"
          className="flex min-h-12 w-full items-center gap-2.5 rounded-lg border border-border bg-sidebar-accent/40 px-2.5 py-2 text-left hover:bg-sidebar-accent data-popup-open:border-primary"
        >
          <ScopeFace scope={scope} />
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label="Switch client or product"
          // Going *to* a place, so what it opens shows no back (`lib/back.ts`).
          data-nav-place
          className="max-h-[min(36rem,var(--available-height))] w-[min(21rem,var(--available-width))] gap-0.5 overflow-y-auto p-2"
        >
          <SwitcherList
            page={page}
            onPicked={() => setOpen(false)}
            onNewClient={() => {
              setOpen(false);
              setCreating(true);
            }}
          />
        </PopoverContent>
      </Popover>
      {creating && <CreateClient onDone={() => setCreating(false)} />}
    </>
  );
}

/**
 * The switcher below `md` (AFK-836): the page header's title, above the
 * page, since the sidebar renders nothing there. It names the client over
 * the product, and opens the same list as a sheet from the bottom edge,
 * where the thumb is. It keeps the page, as the desk's does.
 */
export function PhoneSwitcher() {
  const pathname = usePathname();
  const page = scopeOfPath(pathname).page;
  const { scope } = useScope();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  return (
    <div className="shrink-0 border-b border-border px-3 py-1.5 md:hidden">
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger
          data-usage="Open the switcher"
          className="flex min-h-12 max-w-full items-center gap-2.5 rounded-lg py-1 pr-2.5 pl-1 text-left hover:bg-muted data-popup-open:bg-muted"
        >
          <ScopeFace scope={scope} large />
        </SheetTrigger>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          data-nav-place
          // Below the header it opened from, so the scope you came from stays
          // in sight; the list scrolls inside, never the page.
          className="max-h-[calc(100dvh-3.5rem)] gap-0.5 overflow-y-auto rounded-t-2xl px-3 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom))]"
        >
          <SheetGrip />
          <SheetTitle className="sr-only">Switch client or product</SheetTitle>
          <SwitcherList
            page={page}
            onPicked={() => setOpen(false)}
            onNewClient={() => {
              setOpen(false);
              setCreating(true);
            }}
          />
        </SheetContent>
      </Sheet>
      {creating && <CreateClient onDone={() => setCreating(false)} />}
    </div>
  );
}


/** What the switcher's button says: the scope's initial, and its owner over its name. */
function ScopeFace({ scope, large }: { scope: Scope; large?: boolean }) {
  return (
    <>
      <span
        aria-hidden="true"
        className={`flex shrink-0 items-center justify-center rounded-md bg-muted font-semibold text-primary ${
          large ? "size-8 text-base" : "size-7 text-sm"
        }`}
      >
        {scope.kind === "all" ? <LayoutGrid className="size-4" /> : scope.name.charAt(0).toUpperCase()}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={`truncate text-muted-foreground ${large ? "text-xs" : "text-2xs"}`}>
          {scope.kind === "all" ? "Everything" : scope.kind === "client" ? "Client" : scope.clientName || "Product"}
        </span>{" "}
        <span className={`truncate font-semibold ${large ? "text-base" : "text-sm"}`}>
          {scope.kind === "all" ? "All clients" : scope.name}
        </span>
      </span>
      <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
    </>
  );
}

/** New client…'s dialog, and where a client it makes takes you. */
function CreateClient({ onDone }: { onDone: () => void }) {
  const refreshStatus = useStatusRefresh();
  const router = useRouter();
  const send = useWrite("POST", "/api/clients", { kind: "all" });
  if (!send) return null;
  return (
    <NewClientDialog
      send={send}
      onClose={onDone}
      onCreated={(client) => {
        onDone();
        refreshStatus();
        router.push(`/c/${encodeURIComponent(client.slug)}`);
      }}
    />
  );
}

/** The switcher's list — search, All, the clients and their products, New client… — on the desk's popover and the phone's sheet alike. */
function SwitcherList({
  page,
  onPicked,
  onNewClient,
}: {
  page: SidebarPage | null;
  onPicked: () => void;
  onNewClient: () => void;
}) {
  const status = useAppStatus();
  const statusFailure = useStatusFailure();
  const nav = status?.nav ?? EMPTY_NAV;
  const { scope, choose } = useScope();
  const sight = useSight();
  // New client… is an Admin at All clients', as its route's need says (AFK-2034).
  const makes = useWrite("POST", "/api/clients", { kind: "all" }) !== null;
  const [query, setQuery] = useState("");
  const counts = switcherCounts(status?.inbox ?? { products: [] }, nav);
  const here = page ?? "overview";

  const needle = query.trim().toLowerCase();
  const matches = (name: string) => needle === "" || name.toLowerCase().includes(needle);
  const clients = nav.clients
    .map((c) => ({ ...c, shown: matches(c.name) ? c.products : c.products.filter((p) => matches(p.name)) }))
    .filter((c) => matches(c.name) || c.shown.length > 0);

  const pick = (next: Scope) => {
    choose(next);
    setQuery("");
    onPicked();
  };

  return (
    <>
      {/* 44pt below `lg`, as every row is; 16px text below `md`, under which
          iOS zooms the page in on focus. */}
      <label className="mb-1 flex h-11 shrink-0 items-center gap-2 rounded-md border border-border bg-background px-2.5 lg:h-9">
        <Search className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="sr-only">Find a client or product</span>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a client or product"
          className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground md:text-sm"
        />
      </label>
      {needle === "" && seesAll(sight) && (
        <ScopeRow
          href={pageHref(here, ALL)}
          onPick={() => pick(ALL)}
          selected={scope.kind === "all"}
          count={counts.all}
          icon={<LayoutGrid className="size-4 shrink-0 text-muted-foreground" />}
        >
          All clients
        </ScopeRow>
      )}
      {clients.map((c, i) => {
        const client: Scope = { kind: "client", id: c.id, slug: c.slug, name: c.name };
        return (
          <div key={c.id} className={i > 0 || (needle === "" && seesAll(sight)) ? "mt-1 border-t border-border pt-1" : ""}>
            {/* A row anyone may pick who reaches a page of the client: a role there, or at any of its products (AFK-14294). */}
            {readsUnder(sight, c.id, c.products.map((p) => p.id)) || guestAt(sight).includes(c.id) ? (
              <ScopeRow
                // A Guest's client opens on its Inbox, the one page it holds for them (AFK-14304).
                href={pageHref(readsUnder(sight, c.id, c.products.map((p) => p.id)) ? here : "inbox", client)}
                onPick={() => pick(client)}
                selected={sameScope(scope, client)}
                count={counts.clients.get(c.id) ?? 0}
                bold
              >
                {c.name}
              </ScopeRow>
            ) : (
              // A client you hold no role at: its name heads your products there, and goes nowhere.
              <p className="flex min-h-11 items-center truncate px-2.5 text-sm font-semibold text-muted-foreground lg:min-h-9">
                {c.name}
              </p>
            )}
            {c.shown.map((p) => {
              const product: Scope = {
                kind: "product",
                id: p.id,
                slug: p.slug,
                name: p.name,
                clientId: c.id,
                clientName: c.name,
              };
              return (
                <ScopeRow
                  key={p.id}
                  // A page an unmanaged product doesn't list opens its Overview instead (AFK-2647).
                  href={pageHref(pageOnProduct(here, p.managed !== false) ? here : "overview", product)}
                  onPick={() => pick(product)}
                  selected={sameScope(scope, product)}
                  count={counts.products.get(p.id) ?? 0}
                  indent
                  sub={p.managed === false ? "Unmanaged" : undefined}
                  chip={
                    // A ready kick-off, found from any page (AFK-446,
                    // AFK-1955): green because it is ready; it goes when it starts.
                    p.demo && (
                      <span
                        className="shrink-0 rounded-full bg-success-soft px-1.5 text-2xs font-medium text-success"
                        title={p.demo.state === "late" ? "Kick-off ready, late" : "Kick-off ready"}
                      >
                        Kick-off
                      </span>
                    )
                  }
                >
                  {p.name}
                </ScopeRow>
              );
            })}
          </div>
        );
      })}
      {/* Until the status answers, the list isn't known, so nothing can be said not to match it (AFK-4708). */}
      {!status ? (
        <Loading failure={statusFailure} name="afk's status" className="px-2.5 py-2" />
      ) : (
        needle !== "" && clients.length === 0 && <p className="px-2.5 py-2 text-sm text-muted-foreground">Nothing matches.</p>
      )}
      {makes && (
      <button
        type="button"
        onClick={onNewClient}
        className="mt-1 flex min-h-11 shrink-0 items-center gap-2.5 border-t border-border px-2.5 text-sm text-muted-foreground hover:text-foreground lg:min-h-9"
      >
        <Plus className="size-4 shrink-0" />
        New client…
      </button>
      )}
    </>
  );
}

function ScopeRow({
  href,
  onPick,
  selected,
  count,
  bold,
  indent,
  icon,
  chip,
  sub,
  children,
}: {
  href: string;
  onPick: () => void;
  selected: boolean;
  count: number;
  bold?: boolean;
  indent?: boolean;
  icon?: React.ReactNode;
  chip?: React.ReactNode;
  /** A line under the name: Unmanaged, on a product another team runs (AFK-2647). */
  sub?: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      onClick={onPick}
      aria-current={selected ? "true" : undefined}
      className={`flex min-h-11 items-center gap-2.5 rounded-md pr-2.5 text-sm hover:bg-muted lg:min-h-9 ${
        indent ? "pl-6" : "pl-2.5"
      } ${selected ? "bg-muted" : ""}`}
    >
      {icon}
      {sub ? (
        <span className="flex min-w-0 flex-1 flex-col py-1">
          <span className={`truncate ${bold ? "font-semibold" : ""}`}>{children}</span>
          <span className="truncate text-2xs text-muted-foreground">{sub}</span>
        </span>
      ) : (
        <span className={`min-w-0 flex-1 truncate ${bold ? "font-semibold" : ""}`}>{children}</span>
      )}
      {chip}
      {count > 0 && <span className="shrink-0 text-xs font-medium text-warning">{count}</span>}
      {selected && <Check aria-label="Current" className="size-4 shrink-0 text-primary" />}
    </Link>
  );
}
