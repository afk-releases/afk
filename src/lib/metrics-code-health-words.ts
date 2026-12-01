import { addDays } from "date-fns/addDays";
import { format } from "date-fns/format";
import type { CodeHealthLandedWeek, CodeHealthMetrics, CodeHealthWeek } from "./domain/metrics-code-health";
import { pointsWords, shareTenths, shareWords } from "./code-health/share-words";

/**
 * The words of Metrics' Code health tiles (AFK-11279), the design's and the
 * plan's words table's, apart from the page so each state's words are held
 * by a test. Each tile's detail comes as `long`, for a desk, and `short`,
 * for a phone tile two to a row.
 */

export interface TileWords {
  long: string;
  short: string;
}

const count = (n: number) => n.toLocaleString("en-GB");
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;
const both = (words: string): TileWords => ({ long: words, short: words });
const day = (iso: string, pattern = "d MMM") => format(new Date(iso), pattern);

/** A target as its register gives it: `98%`, `97.5%`. */
export const targetWords = (target: number) => `${Number((target * 100).toFixed(1))}%`;

/** A week before a record began. */
export const notRecorded = (began: string | null) => (began === null ? "Not recorded yet." : `Not recorded before ${day(began)}.`);

/** The week's share landed without a smell, as the server's `cleanShare` gave it, or null where no new or changed function landed. */
export const weekShare = (landed: CodeHealthLandedWeek | null): number | null => landed?.share ?? null;

/** The share as the section words it, beside `target`. */
export function shareOf(landed: CodeHealthLandedWeek, target: number | null): string {
  return shareWords(weekShare(landed)!, { target, missed: landed.missed });
}

/** The share's tenths as worded, which the change line moves by; null where nothing landed. */
export function shareTenthsOf(landed: CodeHealthLandedWeek | null, target: number | null): number | null {
  const share = weekShare(landed);
  return share === null ? null : shareTenths(share, { target, missed: landed!.missed });
}

/** How the share moved on last week, in points as they read; null where either week has nothing to compare. */
export function shareMoved(now: number | null, last: number | null): { words: TileWords; better: boolean | null } | null {
  if (now === null || last === null) return null;
  const d = now - last;
  if (d === 0) return { words: { long: "Level with last week", short: "Level" }, better: null };
  const moved = `${d > 0 ? "Up" : "Down"} ${pointsWords(d)}`;
  return { words: { long: `${moved} on last week`, short: moved }, better: d > 0 };
}

/** How the count at main moved on last week; null where either week read nothing, or where the products read differ. */
export function mainMoved(week: CodeHealthWeek, last: CodeHealthWeek | null): { words: TileWords; better: boolean | null } | null {
  if (!week.main || !last?.main) return null;
  if (week.main.productIds.join() !== last.main.productIds.join()) return null;
  const d = week.main.pastLimit - last.main.pastLimit;
  if (d === 0) return { words: { long: "Level with last week", short: "Level" }, better: null };
  const moved = `${d > 0 ? "Up" : "Down"} ${count(Math.abs(d))}`;
  return { words: { long: `${moved} on last week`, short: moved }, better: d < 0 };
}

/** What the share tile says under its figure. */
export function shareDetail(s: CodeHealthMetrics, landed: CodeHealthLandedWeek | null, products: number | null): TileWords {
  if (landed === null) return both(notRecorded(s.began.counts));
  if (landed.newOrChanged === 0) return both("No new or changed function landed.");
  const of = `${count(landed.newOrChanged - landed.missed)} of ${count(landed.newOrChanged)}`;
  if (products !== null) return { long: `${of} new or changed functions landed, across ${plural(products, "product", "products")}. Each product's target is on its row.`, short: `${of}.` };
  if (s.target === null) return { long: `${of} new or changed functions landed. The product's Quality register sets no Code health target.`, short: `${of}. No target.` };
  return { long: `${of} new or changed functions landed. The Quality register's target is ${targetWords(s.target)}.`, short: `${of}. Target ${targetWords(s.target)}.` };
}

/** What the set-aside tile says under its figure. */
export function setAsideDetail(s: CodeHealthMetrics, landed: CodeHealthLandedWeek | null): TileWords {
  if (landed === null) return both(notRecorded(s.began.counts));
  if (s.adopted === 0) {
    const none = landed.explained === 0 ? " None this week." : "";
    return { long: `Functions landed past a limit, with a reason in a commit body.${none}`, short: "With a reason in a commit body." };
  }
  return { long: "Functions landed past a limit, with a reason in a commit body that their Verify accepted. Each counts against the share.", short: "With a reason a Verify accepted." };
}

const NOT_ADOPTED: TileWords = {
  long: "Nothing refuses a function past a limit here: this product's Verification standard has no Code health section.",
  short: "No Code health section.",
};

const NONE_ADOPTED: TileWords = {
  long: "Nothing refuses a function past a limit: no product's Verification standard has a Code health section.",
  short: "No Code health section.",
};

/** What the refused tile says under its figure; `products` is how many are in scope, at a client or All. */
export function refusedDetail(s: CodeHealthMetrics, week: CodeHealthWeek, products: number | null): TileWords {
  if (s.adopted === 0) return products === null ? NOT_ADOPTED : NONE_ADOPTED;
  if (week.asks === null) return both(notRecorded(s.began.asks));
  const of = `${count(week.asks.refused)} of ${count(week.asks.all)} asks for a Verify`;
  const short = `Of ${count(week.asks.all)} asks for a Verify.`;
  if (products === null) return { long: `${of}: a function past a limit that no commit body explains.`, short };
  const where = s.adopted === 1 ? "the 1 product that has adopted Code health" : `the ${count(s.adopted)} products that have adopted Code health`;
  return { long: `${of}, in ${where}.`, short };
}

/** Which products' mains weren't read this week, by name. */
function unreadWords(unread: string[]): string {
  if (unread.length === 1) return ` ${unread[0]}'s main wasn't read this week.`;
  return ` ${count(unread.length)} products' mains weren't read this week.`;
}

/** What the tile at main says under its figure, where the week read; `products` as for `refusedDetail`. */
function readDetail(s: CodeHealthMetrics, main: NonNullable<CodeHealthWeek["main"]>, products: number | null): TileWords {
  const on = day(main.readOn, "EEE d MMM");
  if (products === null) return { long: `Read ${on}, across ${plural(main.files, "file", "files")} and ${plural(main.functions, "function", "functions")}.`, short: `Functions past a limit, read ${on}.` };
  const read = main.productIds.length;
  const inWhich = read === s.expected ? `in all ${count(read)} products` : `in ${count(read)} of ${count(s.expected)} products`;
  const unread = s.unread.length > 0 ? unreadWords(s.unread) : "";
  return { long: `Read by ${on}, ${inWhich}.${unread}`, short: `Functions past a limit, read by ${on}.` };
}

/** Whether a record that began at `began` had not begun by the end of the week of `monday`. */
export function beforeRecord(began: string | null, monday: string): boolean {
  if (began === null) return true;
  return Date.parse(began) >= addDays(new Date(`${monday}T00:00:00`), 7).getTime();
}

/** What the tile at main says under its figure, for the week shown. */
export function mainDetail(s: CodeHealthMetrics, week: CodeHealthWeek, products: number | null): TileWords {
  if (week.main) return readDetail(s, week.main, products);
  if (week.failed) return both(`Couldn't read main on ${day(week.failed.on)}: ${week.failed.why.replace(/\.$/, "")}.`);
  if (beforeRecord(s.began.readings, week.monday)) return both(notRecorded(s.began.readings));
  return both("Not read this week.");
}
