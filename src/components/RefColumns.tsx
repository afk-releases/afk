import type { ReactNode } from "react";
import { ScrollRegion } from "./ScrollRegion";

/**
 * A ref's page in two columns (AFK-3451, AFK-3411's design), the todo's and
 * the epic's alike (AFK-3453), so the two can't drift. They follow the
 * page's own width, by a container query, so a collapsed sidebar counts:
 * from 64rem of page the side column sits beside the main one at 340px, and
 * at 420px from 88rem, each column scrolling inside the window. Narrower,
 * the side column's sections follow the main column, and the page scrolls
 * once. The main column keeps a reading width, 760px at most, centred in
 * the space it has; `wide` gives it 860px, for an epic's table of todos.
 */
export default function RefColumns({
  refId,
  main,
  side,
  wide = false,
}: {
  refId: string;
  main: ReactNode;
  side: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="@container min-h-0 flex-1">
      {/* Each scroller takes focus while it scrolls (ScrollRegion), so a
          page with nothing to Tab to still scrolls from the keyboard: a
          trust todo read by someone who can't answer it (AFK-3452). */}
      <ScrollRegion
        label={refId}
        className="h-full overflow-y-auto [scrollbar-gutter:stable] @min-[64rem]:grid @min-[64rem]:grid-cols-[minmax(0,1fr)_340px] @min-[64rem]:overflow-hidden @min-[88rem]:grid-cols-[minmax(0,1fr)_420px]"
      >
        <ScrollRegion
          label={`${refId}, its main column`}
          className="min-h-0 px-4 pt-4 pb-10 lg:px-7 lg:pt-6 @min-[64rem]:overflow-y-auto @min-[64rem]:[scrollbar-gutter:stable]"
        >
          <article className={`mx-auto flex w-full flex-col ${wide ? "max-w-215" : "max-w-190"}`}>{main}</article>
        </ScrollRegion>
        <aside
          aria-label={`About ${refId}`}
          className="min-h-0 border-t border-border bg-card px-4 pt-1 pb-10 @min-[64rem]:overflow-y-auto @min-[64rem]:border-t-0 @min-[64rem]:border-l lg:px-5 [&>*:first-child]:border-t-0"
        >
          {side}
        </aside>
      </ScrollRegion>
    </div>
  );
}
