/**
 * The layout of the rows a title shows in, shared by the pages that draw them
 * and the echo that tells a filer how they will cut it (AFK-5950,
 * `title-cut.ts`), so moving a column moves the echo with it.
 */

/**
 * The desk's table on Plan, from `lg` up where its column holds it; below
 * `lg` the page is the phone's list (AFK-3148). The columns are the design's
 * (AFK-6113, design 2bcd6571 v2): the tick and the handle, the item, growing
 * to at most 600px, Todos, Done by, the chart, taking everything left and
 * never under 355px, and the ⋯. Where the page is narrower than a 1440px
 * window leaves it beside the sidebar (below `@min-[1168px]`), Todos is
 * 200px rather than 220px and the chart never under 260px (AFK-6342). The
 * item is never under 290px: a todo's sub-row leads its title with about
 * 129px (30px in, its 18px mark, a nine-character ref in 12px mono and two
 * 8px gaps, as `planRoom` in `title-cut.ts` counts it), and 10rem of title
 * follows. A column narrower than the grid at its floors, 984px
 * (`planFloor`), draws the phone's list instead (AFK-14029).
 */
export const PLAN_GRID =
  "grid grid-cols-[14px_18px_minmax(290px,600px)_200px_84px_minmax(260px,1fr)_24px] @min-[1168px]:grid-cols-[14px_18px_minmax(290px,600px)_220px_84px_minmax(355px,1fr)_24px] gap-x-3 pr-4 pl-1.5";

/** The Explorations list's splitter bounds (AFK-231): the todo master column's. */
export const EXPLORATIONS_LIST = { min: 220, max: 640, initial: 300 } as const;
