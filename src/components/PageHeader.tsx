import { type ReactNode } from "react";
import BackControl, { type BackParent } from "./BackControl";
import LeadBox from "./LeadBox";
import LimitGauge from "./LimitGauge";
import TabTitle from "./TabTitle";
import { TerminalHeaderButton } from "./TerminalSheet";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";

/**
 * Every page's top bar. One shape, so a title on the board and a title on a
 * bug can never drift apart, and so there is exactly one place to hang
 * something global — today the limit gauge and the terminal, on the far right.
 *
 * The slots run left to right: the back (`BackControl`), `lead` (a ref chip
 * or icon), `title`, `meta` (status pills, counts), then `actions` pushed to
 * the right. Everything but `title` is optional.
 *
 * The sessions bell sat here below `lg` until AFK-685: what needs you is the
 * Inbox now, first on the rail and the tab bar.
 *
 * The terminal button beside it is there on the same terms (AFK-275): the nav
 * rail, whose foot opens the terminal at `lg`, does not render below `md`,
 * and the tab bar's five tabs already fill a 320pt screen. It costs the title
 * a second thumb's width, which is what the floor below had to give up a rem
 * of.
 *
 * The sidebar toggle leads the row on the same terms and for the same reason:
 * there is no sidebar below `md` to toggle. ⌘B does this without aiming.
 *
 * The back leads the row at every width (AFK-984): `‹ <where you came
 * from>` when the page was arrived at from inside afk in this tab, a step
 * back in the browser's history; `‹ <parent>` when it was arrived at cold
 * and has a `parent`; nothing on a sidebar destination arrived at cold or by
 * place. The breadcrumb trail it replaced went with it. The page names
 * itself for a page arrived at from it by `place`, else its title.
 *
 * It names the browser tab too (AFK-867), from the same title and the
 * path's scope, so the heading and the tab cannot drift apart.
 */
export default function PageHeader({
  parent,
  place,
  lead,
  title,
  meta,
  actions,
  controls,
  tab,
  tabCount,
}: {
  /**
   * Where the back goes when the page was arrived at cold: a deep link, a new
   * tab, a push. Absent on a sidebar destination, which has none.
   */
  parent?: BackParent;
  /**
   * What the back on a page arrived at from this one reads, where `title`
   * isn't plain text or isn't how the place names itself: an entity's page
   * by its ref.
   */
  place?: string;
  /** A ref chip or icon, between the back and the title. */
  lead?: ReactNode;
  title: ReactNode;
  /** Status pills, counts, subtitles — sit just after the title. */
  meta?: ReactNode;
  /** Page actions, right-aligned before the terminal and the gauge. */
  actions?: ReactNode;
  /**
   * The page's own controls, such as New client…: beside `actions` at `lg`,
   * and below it on a row of their own beneath the header (AFK-981), so the
   * back, the title and the global buttons keep the header at 320pt.
   */
  controls?: ReactNode;
  /**
   * The tab's name, where `title` is not plain text or says more than the
   * page's name — a ref chip's ref belongs in it, for one.
   */
  tab?: string;
  /** The Inbox's open count, which its tab alone carries. */
  tabCount?: number;
}) {
  const name = place ?? (typeof title === "string" ? title : tab ?? null);

  // Below `lg` the title gives ground last and never all of it: `meta` is
  // the flexible one, and without a floor here a wordy one wins the row
  // and the title renders as "Prot…". The cap keeps a long title from
  // pushing `actions` off the screen — past it, `truncate` takes over as
  // before.
  //
  // The floor is a `min-w`, not `shrink-0` (AFK-262): on a 320px screen
  // the row can be over its width with the title still inside its 60%
  // cap — a product page spends 32px on the back arrow, 24px on the icon
  // and 86px on a run chip and the right-hand controls — and a title that
  // cannot shrink at all pushes them off the edge instead of losing a word. Five
  // rems is what "Prot…" was about: the title yields only what the row
  // actually needs, and stops well before it stops being a title.
  //
  // AFK-262 set that floor at six, against a row carrying one control on
  // its right. AFK-275 put a second one there, and a rem of title was
  // the cheapest of the four places the 38pt could have come from — the
  // other three, all spent too, were the header's gaps, the actions
  // cluster's, and the row's own padding.
  //
  // The cap is of the header's width (`cqw`, the header being the container),
  // so it holds the same inside the box a lead shares with the title (below),
  // where the title is placed first and grows from its floor into what the
  // lead leaves.
  const heading = (
    <h1
      className={cn(
        "text-lg font-semibold tracking-tight truncate shrink-[5] max-lg:max-w-[60cqw] max-lg:min-w-20",
        lead && "max-lg:order-first max-lg:grow max-lg:basis-20",
      )}
    >
      {title}
    </h1>
  );

  return (
    // Tighter below `lg`, where the row is fullest and the widest thing in
    // it is the space between things: a 320pt product page spends its width
    // on a back, an icon, a title, a run chip and two 44pt controls, and
    // at `gap-3` throughout that is 38pt more than the screen has.
    <>
    <header className="group/header @container/header flex items-center gap-2 px-4 py-3 border-b border-border shrink-0 min-w-0 lg:gap-3">
      <TabTitle name={tab ?? (typeof title === "string" ? title : null)} count={tabCount} />
      <SidebarTrigger className="-ml-1 hidden shrink-0 text-muted-foreground md:flex" />
      <BackControl parent={parent} name={name} />
      {lead ? (
        // Below `lg` the lead gives way after the back's label, and whole
        // (AFK-9279): a ref cut to "AFK-17…" names another thing. `LeadBox`
        // hides it, and keeps a lead that is a link out of the tab order
        // while it is hidden (AFK-9314).
        <LeadBox lead={lead}>{heading}</LeadBox>
      ) : (
        heading
      )}
      {meta && (
        // Below `lg` the row gives way in order (AFK-1057): `meta` first,
        // then the back's label where the back shows, then the lead, whole
        // (AFK-9279, above), the title last. That
        // holds with or without the back (AFK-1998): without it a `contents`
        // box let `meta` wrap and the title read "Explorati…". `meta` hides
        // whole rather than truncating to "0 o…", and only where the row
        // can't hold it, so a 390pt phone keeps what fits: it sits on one
        // line, after an empty item, in a box one line high, so once the box
        // is narrower than it, it wraps onto the clipped second line. Its
        // factor, a million times the back's (`BackControl`), makes it the
        // first to shrink, before the back's label loses even the fraction
        // of a pixel an ellipsis shows at; its gap is inside it, so it goes
        // with it. At `lg` the box is `contents`, and the row is as it was.
        <span className="contents min-w-0 shrink-[1000000000000] flex-wrap content-start overflow-hidden max-lg:-ml-2 max-lg:flex max-lg:h-6">
          <span aria-hidden className="hidden h-6 w-0 max-lg:block" />
          <span className="contents h-6 items-center gap-2 pl-2 max-lg:flex max-lg:whitespace-nowrap">
            {meta}
          </span>
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1.5 lg:gap-3">
        {controls && <div className="flex items-center gap-1.5 max-lg:hidden lg:gap-3">{controls}</div>}
        {actions}
        {/* Both below `lg` only, and for the same reason: at `lg` the status
            bar takes the gauge, and the nav rail's foot takes the terminal.
            The bell that sat here went with AFK-685: what needs you is the
            Inbox, first on the rail and the tab bar. */}
        <TerminalHeaderButton className="lg:hidden" />
        <LimitGauge variant="icon" className="lg:hidden" />
      </div>
    </header>
    {controls && (
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-b border-border px-4 py-2 lg:hidden">
        {controls}
      </div>
    )}
    </>
  );
}
