/**
 * A filed title as the row that shows it cuts it (AFK-5950), and what
 * `add_todo`, `update_todo`, `create_epic`, `update_epic` and `set_title`
 * answer with where that row cuts it: a leading `retitle` sentence that shows
 * the cut and asks for a headline before the filer goes on (AFK-9452). The
 * cut alone read as a result to note, and a desk's "shows whole" as approval,
 * so a title that shows whole on a laptop gets nothing. It is never a number:
 * a count stated to an agent becomes its target (AFK-126, AFK-389).
 *
 * The room is worked out from the rows' own layout (`title-rows.ts`): Plan's
 * grid string, parsed, at a desk's window and a laptop's with the sidebar
 * open, less what leads the title in its row, over the two lines a row wraps
 * a title to (AFK-5951); and the Explorations list at
 * its default width, over the two lines it wraps a name to. Widths are
 * Geist's advances at weight 400, read from `design-fonts/Geist.woff2`
 * (`scripts/geist-advances.mts` reads them again), without kerning, so a cut
 * can sit a character off the browser's.
 */
import { EXPLORATIONS_LIST, PLAN_GRID } from "./title-rows";

/** Geist's advances for U+0020 to U+007E, in thousandths of an em. */
const ASCII = [
  250, 213, 346, 478, 629, 802, 620, 178, 274, 274, 430, 558, 201, 419, 201, 480, 663, 384, 619, 613, 615, 626, 593, 524, 604, 593, 297, 297,
  544, 540, 544, 559, 906, 668, 680, 703, 694, 603, 590, 700, 713, 270, 597, 640, 580, 877, 743, 739, 650, 733, 672, 640, 552, 689, 667, 945,
  606, 576, 544, 347, 455, 347, 426, 557, 248, 551, 595, 546, 595, 561, 395, 594, 581, 244, 260, 590, 267, 877, 581, 573, 595, 595, 379, 520,
  392, 575, 536, 819, 585, 537, 537, 389, 264, 389, 523,
];
/** The few others titles use, likewise. */
const OTHERS: Record<string, number> = { "…": 571, "‘": 203, "’": 203, "“": 368, "”": 368, "–": 591, "—": 907, "·": 201, "→": 600, "×": 502, "é": 561 };
/** Anything else: about a lowercase letter's. */
const OTHER = 560;
/** Geist Mono's one advance, which a ref is set in. */
const MONO = 600;
const ELLIPSIS = "…";

/** A string's width in px, in Geist at this size. */
export function textWidth(text: string, px: number): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    em += code >= 0x20 && code <= 0x7e ? ASCII[code - 0x20] : (OTHERS[ch] ?? OTHER);
  }
  return (em * px) / 1000;
}

function monoWidth(text: string, px: number): number {
  return ([...text].length * MONO * px) / 1000;
}

/** A Tailwind spacing step in px (`3` is 12px). */
const step = (s: string) => Number(s) * 4;

type Grid = { columns: string[]; gap: number; padding: number };

/**
 * `PLAN_GRID` read back: the narrow desk's columns, and the wide desk's from
 * the container width its `@min-[…]` names.
 */
export function readGrid(grid: string = PLAN_GRID): { narrow: Grid; wide: Grid; wideFrom: number } {
  const narrow = /(?:^|\s)grid-cols-\[([^\]]+)\]/.exec(grid);
  const wide = /@min-\[(\d+)px\]:grid-cols-\[([^\]]+)\]/.exec(grid);
  const gap = /(?:^|\s)gap-x-([\d.]+)/.exec(grid);
  if (!narrow || !wide || !gap) throw new Error(`Plan's grid no longer reads as columns and a gap: ${grid}`);
  const padding = ["pl", "pr"].reduce((sum, side) => sum + step(new RegExp(`(?:^|\\s)${side}-([\\d.]+)`).exec(grid)?.[1] ?? "0"), 0);
  const cols = (s: string) => s.split("_");
  return {
    narrow: { columns: cols(narrow[1]), gap: step(gap[1]), padding },
    wide: { columns: cols(wide[2]), gap: step(gap[1]), padding },
    wideFrom: Number(wide[1]),
  };
}

/** The sidebar, open: `SIDEBAR_WIDTH`, 16rem, in `ui/sidebar.tsx`. */
export const SIDEBAR_PX = 256;
/**
 * The scrollbar beside Plan's list: none, since a Mac's and a headless
 * Chrome's overlay the page, as a pinned copy measured (a 1440px window left
 * the list 1184px). A classic one would cut a title 16px sooner.
 */
const SCROLLBAR_PX = 0;

/** The two windows a cut is shown at. */
export const WINDOWS = [
  { key: "desk (1920px)", px: 1920 },
  { key: "laptop with the sidebar (1440px)", px: 1440 },
] as const;

/** A column of Plan's grid as its least and most px: `200px`, `minmax(0,600px)`, `minmax(355px,1fr)`, `1fr`. */
function track(column: string): { min: number; max: number } {
  const px = /^(\d+)px$/.exec(column);
  if (px) return { min: Number(px[1]), max: Number(px[1]) };
  if (/^\d*fr$/.test(column)) return { min: 0, max: Infinity };
  const mm = /^minmax\((\d+)(?:px)?,(?:(\d+)px|(\d*fr))\)$/.exec(column);
  if (mm) return { min: Number(mm[1]), max: mm[2] ? Number(mm[2]) : Infinity };
  throw new Error(`Plan's grid has a column that isn't px, fr or a minmax of them: ${column}`);
}

/**
 * The title cell of Plan's grid in a window this wide, with the sidebar
 * open: the third column (the tick, the handle, then the item), which takes
 * what the others leave at their least, up to its own most (AFK-6113), as
 * the browser grows a capped column before an fr one.
 */
export function planTitleCell(windowPx: number, grid: string = PLAN_GRID): number {
  const g = readGrid(grid);
  const container = windowPx - SIDEBAR_PX - SCROLLBAR_PX;
  const { columns, gap, padding } = container >= g.wideFrom ? g.wide : g.narrow;
  const tracks = columns.map(track);
  const others = tracks.reduce((sum, t, i) => sum + (i === 2 ? 0 : t.min), 0);
  const rest = container - others - gap * (columns.length - 1) - padding;
  return Math.min(tracks[2].max, Math.max(tracks[2].min, rest));
}

/**
 * How a row leads its title, as PlanView draws it. A todo is a sub-row under
 * its epic or upkeep (`SubRow`): 30px in, its kind's 18px mark, its ref in
 * 12px mono, 8px apart, the title in 12px. An epic or a milestone is an item
 * (`ItemTitle`): the 24px chevron, then its marker (an epic's pill, 12px
 * wider than its label in 11px; a milestone's 14px flag and its ref in 11px
 * mono), 6px apart, the title in 14px.
 */
export type PlanRowOf =
  | { kind: "todo"; ref: string }
  | { kind: "milestone"; ref: string }
  | { kind: "epic"; pill: string };

function planRoom(row: PlanRowOf): { lead: number; px: number } {
  if (row.kind === "todo") return { lead: 30 + 18 + 8 + monoWidth(row.ref, 12) + 8, px: 12 };
  const marker = row.kind === "milestone" ? 14 + 6 + monoWidth(row.ref, 11) : Math.max(24, textWidth(row.pill.toUpperCase(), 11) * 1.03 + 12);
  return { lead: 24 + 6 + marker + 6, px: 14 };
}

const WHOLE = "shows whole";

/**
 * Text clamped at its second line (`line-clamp-2`, `wrap-anywhere`): that it
 * shows whole, or its first line and as much of the second as fits before "…".
 */
function clampTwo(text: string, room: number, px: number): string {
  const lines = wrap(text, room, px);
  if (lines.length <= 2) return WHOLE;
  return `${lines[0]} ${endWith(lines[1], room, px)}`;
}

/**
 * The narrowest column Plan's desk grid fits (AFK-14029): the narrow desk's
 * tracks at their least, its gaps and its padding. A narrower column draws
 * the phone's list, since the grid would scroll it sideways.
 */
export function planFloor(grid: string = PLAN_GRID): number {
  const { columns, gap, padding } = readGrid(grid).narrow;
  return columns.reduce((sum, c) => sum + track(c).min, 0) + gap * (columns.length - 1) + padding;
}

/**
 * A todo's or an epic's title, as Plan's row shows it at a desk and on a
 * laptop: wrapped to a second line where it doesn't fit, and cut there
 * (AFK-5951).
 */
export function onPlan(title: string, row: PlanRowOf, grid: string = PLAN_GRID): Record<string, string> {
  const { lead, px } = planRoom(row);
  return Object.fromEntries(WINDOWS.map((w) => [w.key, clampTwo(title, planTitleCell(w.px, grid) - lead, px)]));
}

/**
 * An exploration's name as the Explorations list shows it: the list at its
 * default width, whatever the window, less its 12px padding, the row's 1px
 * border and 12px padding, over two lines of 14px (`line-clamp-2`), broken at
 * spaces and anywhere inside a word too long for a line (`wrap-anywhere`).
 */
export function onExplorations(title: string): Record<string, string> {
  const room = EXPLORATIONS_LIST.initial - 2 * 12 - 2 * 1 - 2 * 12;
  return { "the list at its default width": clampTwo(title, room, 14) };
}

/** Lines as the browser wraps them: at spaces, and inside a word wider than a line. */
function wrap(text: string, room: number, px: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (let word of text.trim().split(/\s+/)) {
    while (word) {
      const tried = line ? `${line} ${word}` : word;
      if (textWidth(tried, px) <= room) {
        line = tried;
        word = "";
      } else if (line) {
        lines.push(line);
        line = "";
      } else {
        const chars = [...word];
        let n = chars.length - 1;
        while (n > 1 && textWidth(chars.slice(0, n).join(""), px) > room) n--;
        lines.push(chars.slice(0, n).join(""));
        word = chars.slice(n).join("");
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** A clamped last line: as much of it as fits before "…". */
function endWith(line: string, room: number, px: number): string {
  const chars = [...line];
  let n = chars.length;
  while (n > 0 && textWidth(chars.slice(0, n).join("") + ELLIPSIS, px) > room) n--;
  return chars.slice(0, n).join("").trimEnd() + ELLIPSIS;
}

/** What a filer retitles with, as the ask names it. */
export type RetitleWith = "update_todo" | "update_epic";

/**
 * The `retitle` field a title-writing tool leads its answer with, where
 * Plan's row cuts the title on a laptop (AFK-9452): one sentence showing what
 * is left and asking for a headline. Spread first into the answer, it is
 * nothing where the title shows whole.
 */
export function retitleOnPlan(title: string, row: PlanRowOf, tool: RetitleWith): { retitle?: string } {
  const laptop = onPlan(title, row)[WINDOWS[1].key];
  if (laptop === WHOLE) return {};
  return { retitle: `On a laptop Plan cuts this title to "${laptop}", so retitle it as a headline with ${tool} before going on.` };
}

/** The same for an exploration's name, where the Explorations list cuts it. */
export function retitleOnExplorations(title: string): { retitle?: string } {
  const [cut] = Object.values(onExplorations(title));
  if (cut === WHOLE) return {};
  return { retitle: `The Explorations list cuts this name to "${cut}", so rename it as a headline with set_title before going on.` };
}

/**
 * A title afk's own parts build (AFK-11295): `before`, then `part`, then
 * `after`, where only `part` varies, such as a test's or a journey's title.
 * Where Plan's row at a desk would cut it, `part` is cut at its last word
 * that fits, with "…", so the work's verb in `before` and what follows stay
 * whole and no word is cut; inside a word only where its first word alone
 * doesn't fit. The row leads with a ref not yet minted, so it is measured
 * with the widest the product's prefix mints now.
 */
export function fitOnPlan(before: string, part: string, after: string, prefix: string): string {
  const row = { kind: "todo", ref: `${prefix}-99999` } as const;
  const whole = (title: string) => onPlan(title, row)[WINDOWS[0].key] === WHOLE;
  const own = part.trim();
  if (whole(`${before}${own}${after}`)) return `${before}${own}${after}`;
  const cut = (kept: string) => `${before}${kept.replace(/[\s,;:.]+$/, "")}${ELLIPSIS}${after}`;
  const words = own.split(/\s+/);
  for (let n = words.length - 1; n >= 1; n--) {
    if (whole(cut(words.slice(0, n).join(" ")))) return cut(words.slice(0, n).join(" "));
  }
  const chars = [...own];
  let n = chars.length - 1;
  while (n > 1 && !whole(cut(chars.slice(0, n).join("")))) n--;
  return cut(chars.slice(0, n).join(""));
}

/** The prefix of a minted ref: `AFK` of `AFK-123`. */
export function prefixOf(ref: string): string {
  return ref.replace(/-\d+$/, "");
}
