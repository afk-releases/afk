"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { LayoutGrid } from "lucide-react";
import { settingsTabs, type Scope, type SettingsLevel } from "@/lib/scope";
import PageHeader from "./PageHeader";
import { releaseDot, releaseDotName, useRelease } from "./ReleaseControl";
import AllClientsSettings from "./AllClientsSettings";
import ClientSettings from "./ClientSettings";
import ProductSettings from "./ProductSettings";
import { SettingsScope } from "./SettingsScope";
import { useSight } from "./SightProvider";
import { may } from "@/lib/sight";
import { useHashLanding } from "./hash-landing";
import { useDetail } from "@/lib/client-data";
import MissingOrLoading from "./MissingOrLoading";
import { type RoleScope } from "@/lib/domain/jobs";
import { productDetailUrl } from "@/lib/domain/route-contracts";

/**
 * Settings at every scope (AFK-980): how a place is run, where Overview says
 * what it is. Each setting lives at the level it applies to — All clients, a
 * client or a product — and `/settings`, `/c/<client>/settings` and
 * `/p/<product>/settings` are each level's own page.
 *
 * **The tabs keep you where you are.** Above a product sit its own tab, its
 * client's and All clients'; above a client, its own and All clients'; none
 * at All. A level above is a path under the scope you are at
 * (`/p/afk/settings/client`), so stepping up to check an inherited value
 * leaves the switcher on the product. Moving between them is navigating by
 * place, so the strip carries `data-nav-place` (AFK-984) and shows no back.
 *
 * **The section list** down the left side, at `lg`, names the page's cards and
 * goes to each. It reads the cards themselves (`data-section` on
 * `SettingsCard`), so a card that draws nothing here — Cells on a Mac with
 * none — is not listed, and the list can never name a card the page lacks.
 * An anchor in the path (`#credentials`) lands on its card once the card has
 * drawn, since every level reads its cards after the page is up.
 */

export default function SettingsScreen({ scope, level }: { scope: Scope; level: SettingsLevel }) {
  const read = settingsRead(scope, level);
  const page = <SettingsPage scope={scope} level={level} />;
  return read ? (
    <UnlessGone endpoint={read.endpoint} noun={read.noun}>
      {page}
    </UnlessGone>
  ) : (
    page
  );
}

/**
 * The read a product's or client's level stands on, which its cards share:
 * where it answers 404, the product or client went while the page was open.
 */
function settingsRead(scope: Scope, level: SettingsLevel): { endpoint: string; noun: string } | null {
  if (level === "product" && scope.kind === "product") {
    // The lean read the product's cards share (AFK-2962), so this check fetches nothing of its own.
    return { endpoint: productDetailUrl(scope.id), noun: "product" };
  }
  if (level === "client" && (scope.kind === "product" || scope.kind === "client")) {
    const id = scope.kind === "product" ? scope.clientId : scope.id;
    return { endpoint: `/api/clients/${encodeURIComponent(id)}`, noun: "client" };
  }
  return null;
}

/**
 * Settings for something that's gone is the not-found page (AFK-1236), in
 * place of the whole screen rather than under its header, so it has the
 * back to Overview that a sidebar destination's header doesn't.
 */
function UnlessGone({ endpoint, noun, children }: { endpoint: string; noun: string; children: ReactNode }) {
  const { missing } = useDetail(endpoint);
  if (missing) return <MissingOrLoading missing noun={noun} title="Settings" />;
  return children;
}

function SettingsPage({ scope, level }: { scope: Scope; level: SettingsLevel }) {
  const sight = useSight();
  // Settings are a Member's to read and an Admin's to change (AFK-1039): a
  // level you can't read has no tab, and one you can't change is read-only.
  const tabs = settingsTabs(scope).filter((t) => may(sight, "steer", levelScope(scope, t.level)));
  const changes = may(sight, "admin", levelScope(scope, level));
  const here =
    level === "all"
      ? "All clients"
      : level === "client"
        ? scope.kind === "product"
          ? scope.clientName
          : scope.kind === "client"
            ? scope.name
            : ""
        : scope.kind === "product"
          ? scope.name
          : "";
  return (
    <SettingsScope.Provider value={scope}>
      <div className="flex h-full flex-col overflow-hidden">
        <PageHeader
          title="Settings"
          tab="Settings"
          meta={<span className="min-w-0 truncate text-xs text-muted-foreground">{here}</span>}
        />
        {tabs.length > 0 && <LevelTabs scope={scope} level={level} tabs={tabs} />}
        <Sections key={`${scope.kind}:${scope.kind === "all" ? "" : scope.id}:${level}`}>
          {!changes && (
            <p className="rounded-lg border border-border bg-card px-3.5 py-3 text-sm text-muted-foreground" data-read-only-settings>
              You can read these settings. Only an Admin of {here || "this scope"} can change them.
            </p>
          )}
          {/* Every control below an Admin is disabled at once (AFK-1039); the server refuses the writes anyway. */}
          <fieldset disabled={!changes} className="contents">
            {level === "all" ? (
              <AllClientsSettings />
            ) : level === "client" ? (
              <ClientSettings clientId={scope.kind === "product" ? scope.clientId : scope.kind === "client" ? scope.id : ""} />
            ) : (
              <ProductSettings productId={scope.kind === "product" ? scope.id : ""} />
            )}
          </fieldset>
        </Sections>
      </div>
    </SettingsScope.Provider>
  );
}

/** The scope a level of Settings is at: All clients, the client, or the product. */
function levelScope(scope: Scope, level: SettingsLevel): RoleScope {
  if (level === "all" || scope.kind === "all") return { kind: "all" };
  if (level === "client") return { kind: "client", id: scope.kind === "product" ? scope.clientId : scope.id };
  return { kind: "product", id: scope.id };
}

/** One level's tab: its tile, then its name. The All clients tab carries the version dot. */
function LevelTabs({
  scope,
  level,
  tabs,
}: {
  scope: Scope;
  level: SettingsLevel;
  tabs: { level: SettingsLevel; href: string }[];
}) {
  const release = useRelease();
  const dot = releaseDot(release);
  const name = (l: SettingsLevel) =>
    l === "all" ? "All clients" : l === "client" ? (scope.kind === "product" ? scope.clientName : scope.kind === "client" ? scope.name : "") : scope.kind === "product" ? scope.name : "";
  return (
    // Sideways where the names don't fit, as on a phone.
    <nav
      aria-label="Settings for"
      data-nav-place
      className="flex shrink-0 items-stretch gap-1 overflow-x-auto border-b border-border px-4 lg:px-6"
    >
      {tabs.map((tab) => {
        const active = tab.level === level;
        return (
          <Link
            key={tab.level}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={`flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-2.5 text-sm whitespace-nowrap ${
              active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <span
              aria-hidden="true"
              className="flex size-5 shrink-0 items-center justify-center rounded bg-muted text-2xs font-semibold text-primary"
            >
              {tab.level === "all" ? <LayoutGrid className="size-3" /> : name(tab.level).charAt(0).toUpperCase()}
            </span>
            {name(tab.level)}
            {tab.level === "all" && dot && (
              <span role="img" aria-label={releaseDotName(release) ?? undefined} className={`size-2 shrink-0 rounded-full ${dot}`} />
            )}
          </Link>
        );
      })}
    </nav>
  );
}

type Section = { id: string; label: string };

/**
 * The page's scroll, the section list beside the cards, and the landing on
 * an anchor. Keyed by the level, so a tab starts at the top.
 */
function Sections({ children }: { children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const [sections, setSections] = useState<Section[]>([]);
  const [active, setActive] = useState<string | null>(null);
  // What the cards say they are, as they draw; and the anchor, once its card is there.
  const { landed, went } = useHashLanding(scroller, {
    onDraw: () => {
      const el = column.current;
      if (!el) return;
      const found = [...el.querySelectorAll<HTMLElement>("section[data-section][id]")].map((s) => ({
        id: s.id,
        label: s.dataset.section ?? s.id,
      }));
      setSections((was) =>
        was.length === found.length && was.every((s, i) => s.id === found[i].id && s.label === found[i].label) ? was : found,
      );
    },
    // An anchor inside a card, such as an account's row (AFK-8032), makes its card the one landed on.
    onLand: (id) => setActive(document.getElementById(id)?.closest<HTMLElement>("section[data-section][id]")?.id ?? id),
  });

  // Which card is at the top of the scroll: the last whose top has passed it.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const top = el.getBoundingClientRect().top + 24;
      let current: string | null = sections[0]?.id ?? null;
      for (const s of sections) {
        const node = document.getElementById(s.id);
        if (node && node.getBoundingClientRect().top <= top) current = s.id;
      }
      // At the foot, the last card is the one you are at, unless the one you
      // went to is in view: a card near the foot of a short page can't reach the top.
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2 && sections.length > 0) {
        const went = landed.current ? document.getElementById(landed.current) : null;
        const box = el.getBoundingClientRect();
        const inView = went && went.getBoundingClientRect().top < box.bottom && went.getBoundingClientRect().bottom > box.top;
        current = inView && sections.some((s) => s.id === landed.current) ? landed.current : sections[sections.length - 1].id;
      }
      setActive(current);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [sections]);

  const go = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "smooth" });
    // The anchor goes in the path so the place can be linked, without a navigation.
    window.history.replaceState(window.history.state, "", `#${id}`);
    went(id);
    setActive(id);
  };

  const current = active ?? sections[0]?.id ?? null;
  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
      <div className="mx-auto flex max-w-5xl gap-6 px-4 py-5 lg:px-6">
        <nav aria-label="Sections" className="sticky top-0 hidden w-44 shrink-0 flex-col gap-0.5 self-start lg:flex">
          {sections.map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              aria-current={s.id === current ? "location" : undefined}
              onClick={(e) => {
                e.preventDefault();
                go(s.id);
              }}
              className={`rounded-md px-2.5 py-1.5 text-sm ${
                s.id === current ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {s.label}
            </a>
          ))}
        </nav>
        <div ref={column} className="flex min-w-0 max-w-3xl flex-1 flex-col gap-4">
          {children}
        </div>
      </div>
    </div>
  );
}
