import { addWeeks, dayKey } from "./board-calendar";
import { adoptsCodeHealth, codeHealthFactsOf, codeHealthTarget } from "./code-health/policies";
import type { CodeHealthBegan, CodeHealthLanded, MainReading } from "./domain/code-health";
import type { CodeHealthMetrics, CodeHealthWeek } from "./domain/metrics-code-health";
import type { VerifyAskMark } from "./domain/verify-asks";
import { failedOf, lastReadings, mainHotspots, mainWeek } from "./metrics-code-health-main";
import { byProductOf, landedWeek, type ProductFacts } from "./metrics-code-health-products";
import type { Store } from "./store";

/**
 * Metrics' *Code health* (AFK-11279, the code-health plan's C4): six weeks
 * of how much of the code that landed kept to the Code health limits. The
 * share and what was set aside come from the `code-health` runs of landed
 * landings (AFK-11276), what was refused from the record of each Verify ask
 * (AFK-11277), and what is past a limit at main from the daily readings of
 * each repo (AFK-11278), a repo's reading standing until a newer one settles
 * (AFK-13691). A week before a record began is null, never zero:
 * when each began is read from the store.
 */

/** What the section reads from the store. */
export type CodeHealthDeps = Pick<
  Store,
  "codeHealthLandedBetween" | "verifyAsksBetween" | "mainReadingsBetween" | "mainReadingsStandingAt" | "codeHealthBegan" | "codeHealthPolicyReadings" | "productsByIds" | "listClients"
>;

type Bounds = readonly [number, number];

export interface CodeHealthOpts {
  mondays: Date[];
  current: Date;
  bounds: Bounds[];
  inScope: (r: { productId: string }) => boolean;
  /** The scope: a product's shows its hotspots, a client's and All show each product's row. */
  scope: { kind: "client" | "product" } | null;
}

const inside = (iso: string, [from, to]: Bounds) => {
  const t = Date.parse(iso);
  return t >= from && t < to;
};

/** The earliest of `dates`, or null where none is set. */
const earliest = (dates: (string | null)[]) => dates.filter((d): d is string => d !== null).sort()[0] ?? null;

/** Whether `[from, to)` ended before a record that began at `began`: a week the record says nothing of. */
const before = (began: string | null, [, to]: Bounds) => began === null || to <= Date.parse(began);

function asksWeek(rows: readonly VerifyAskMark[]): { all: number; refused: number } {
  return { all: rows.length, refused: rows.filter((r) => r.refusedForHealth).length };
}

/** What every week reads: the rows in scope, and which products have adopted Code health. */
interface Read {
  landed: CodeHealthLanded[];
  asks: VerifyAskMark[];
  /** Each repo's reading standing at the six weeks' start, then those started in them, oldest first. */
  readings: MainReading[];
  began: CodeHealthBegan[];
  facts: Map<string, ProductFacts>;
}

async function readAll(deps: CodeHealthDeps, opts: CodeHealthOpts): Promise<Read> {
  const [from, to] = [opts.mondays[0].toISOString(), addWeeks(opts.mondays[opts.mondays.length - 1], 1).toISOString()];
  const [landed, asks, standing, readings, began, policies] = await Promise.all([
    deps.codeHealthLandedBetween(from, to),
    deps.verifyAsksBetween(from, to),
    deps.mainReadingsStandingAt(from),
    deps.mainReadingsBetween(from, to),
    deps.codeHealthBegan(),
    deps.codeHealthPolicyReadings(adoptsCodeHealth, codeHealthTarget),
  ]);
  const ours = began.filter((b) => opts.inScope(b) && earliest([b.counts, b.asks, b.readings]) !== null);
  const facts = new Map(
    ours.map((b): [string, ProductFacts] => [b.productId, codeHealthFactsOf(policies[b.productId])]),
  );
  return { landed: landed.filter(opts.inScope), asks: asks.filter((a) => facts.get(a.productId)?.adopted), readings: [...standing, ...readings].filter(opts.inScope), began: ours, facts };
}

function beganOf(read: Read): CodeHealthMetrics["began"] {
  const adopted = read.began.filter((b) => read.facts.get(b.productId)?.adopted);
  return {
    counts: earliest(read.began.map((b) => b.counts)),
    asks: earliest(adopted.map((b) => b.asks)),
    readings: earliest(read.began.map((b) => b.readings)),
  };
}

/** One of the six weeks, Monday `m`, inside `bounds`. */
function weekOf(read: Read, began: CodeHealthMetrics["began"], { m, bounds, current }: { m: Date; bounds: Bounds; current: Date }): CodeHealthWeek {
  const last = lastReadings(read.readings, bounds);
  return {
    monday: dayKey(m),
    current: m.getTime() === current.getTime(),
    landed: before(began.counts, bounds) ? null : landedWeek(read.landed.filter((r) => inside(r.at, bounds))),
    asks: before(began.asks, bounds) ? null : asksWeek(read.asks.filter((r) => inside(r.askedAt, bounds))),
    main: mainWeek(last),
    failed: failedOf(last),
  };
}

/** The products whose readings of main had begun by the end of `bounds`, and of those the ones not read in it. */
function expectedOf(read: Read, bounds: Bounds, week: CodeHealthWeek): { expected: string[]; unread: string[] } {
  const expected = read.began.filter((b) => !before(b.readings, bounds)).map((b) => b.productId);
  const readIds = new Set(week.main?.productIds ?? []);
  return { expected, unread: expected.filter((id) => !readIds.has(id)) };
}

/** The section, for the six weeks `opts` bounds. */
export async function codeHealthOf(deps: CodeHealthDeps, opts: CodeHealthOpts): Promise<CodeHealthMetrics> {
  const kind = opts.scope?.kind ?? null;
  const read = await readAll(deps, opts);
  const began = beganOf(read);
  const weeks = opts.mondays.map((m, i) => weekOf(read, began, { m, bounds: opts.bounds[i], current: opts.current }));
  const shown = opts.bounds[opts.bounds.length - 1];
  const { expected, unread } = expectedOf(read, shown, weeks[weeks.length - 1]);
  const names = unread.length > 0 || kind !== "product" ? await deps.productsByIds([...read.facts.keys()]) : new Map();
  const only = kind === "product" ? [...read.facts.values()][0] : undefined;
  const last = lastReadings(read.readings, shown);
  return {
    weeks,
    began,
    target: only?.target ?? null,
    adopted: [...read.facts.values()].filter((f) => f.adopted).length,
    expected: expected.length,
    unread: unread.map((id) => names.get(id)?.name ?? "Unknown product"),
    hotspots: kind === "product" ? mainHotspots(last, new Set(read.readings.map((r) => r.repo)).size > 1) : null,
    byProduct: kind === "product" ? [] : await byProductOf(deps, { ...read, names, last, inWeek: (iso) => inside(iso, shown) }),
  };
}
