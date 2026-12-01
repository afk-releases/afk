import type { DocMeta } from "./domain/documents";
import type { QualityTargets, TargetQuality, TargetsReading } from "./quality-target-types";
export type { QualityTargets, TargetQuality, TargetsReading } from "./quality-target-types";

export const TARGET_QUALITIES: readonly TargetQuality[] = ["Q1", "Q2", "Q5"];

const LINE = /^\s*`?targets:\s*(.+?)`?\s*$/im;

// Each part's shapes, shared by both parsers and `unreadTargetParts`.
const SPEED = /^\s*(Q\d+)\s+(\d+(?:\.\d+)?)\s*(ms|s)\s+p95\s*$/i;
const ERRORS = /^\s*(Q\d+)\s+(\d+(?:\.\d+)?)\s*%\s+of a route's requests\b/i;
const LANDING_TIME = /^\s*Q\d+\s+(\d+(?:\.\d+)?)\s*min\s+(\S+)\s+p50\s*$/i;
const LANDING_LOST = /^\s*Q\d+\s+(\d+(?:\.\d+)?)\s*%\s+of\s+(\S+)\s+runs\s+lost\s*$/i;
const BROWSER = /^\s*Q5\s+(\d+(?:\.\d+)?)\s*%\s+of an install's page views broken\s*$/i;

/** The `targets:` line of a register's content, or why it names no target for one of Q1, Q2 and Q5. */
export function parseTargetsLine(content: string): TargetsReading {
  const m = LINE.exec(content);
  if (!m) return { ok: false, why: "it has no targets: line" };
  const found: Partial<QualityTargets> = {};
  for (const part of m[1].split(";")) {
    // Disjoint by shape from the landing targets (AFK-2359): Q1 and Q2 only
    // from a part that ends `p95` in `ms` or `s`, Q5 only from a share `of a
    // route's requests`, so a row numbered Q5 that reads `% of suite runs
    // lost` moves no route target.
    const speed = SPEED.exec(part);
    const errors = ERRORS.exec(part);
    if (speed) {
      const q = speed[1].toUpperCase();
      const n = Number(speed[2]);
      if (q === "Q1" || q === "Q2") found[q] = speed[3].toLowerCase() === "s" ? n * 1000 : n;
    } else if (errors && errors[1].toUpperCase() === "Q5") {
      found.Q5 = Number(errors[2]) / 100;
    }
  }
  const missing = TARGET_QUALITIES.filter((q) => found[q] === undefined);
  if (missing.length) return { ok: false, why: `its targets: line names no ${missing.join(", ")}` };
  return { ok: true, targets: found as QualityTargets, line: `targets: ${m[1]}` };
}

/**
 * The landing targets a register signs on the same `targets:` line
 * (AFK-2359), read by keyword whatever the row's number:
 *
 * ```
 * targets: Q11 15 min landing p50; Q11 6 min suite p50; Q11 2% of suite runs lost
 * ```
 *
 * - `<n> min landing p50`: land to landed's median, in every repo;
 * - `<n> min <check> p50`: that check's median passing run, in every repo that has it;
 * - `<n>% of <check> runs lost`: the share of its runs lost to the line.
 *
 * `parseTargetsLine` reads none of these parts, and this reads none of its.
 */
export interface LandingTargets {
  /** Land to landed's median, in ms; null where none is signed. */
  landingMs: number | null;
  /** Each check's median passing run, in ms. */
  checkMs: Record<string, number>;
  /** Each check's share of runs lost (0.02 is 2%). */
  lost: Record<string, number>;
}

/** The landing targets on a register's `targets:` line; none where it has no line. */
export function parseLandingTargets(content: string): LandingTargets {
  const out: LandingTargets = { landingMs: null, checkMs: {}, lost: {} };
  const m = LINE.exec(content);
  if (!m) return out;
  for (const part of m[1].split(";")) {
    const time = LANDING_TIME.exec(part);
    const lost = LANDING_LOST.exec(part);
    if (time) {
      const ms = Number(time[1]) * 60_000;
      if (time[2].toLowerCase() === "landing") out.landingMs = ms;
      else out.checkMs[time[2]] = ms;
    } else if (lost) {
      out.lost[lost[2]] = Number(lost[1]) / 100;
    }
  }
  return out;
}

/**
 * Q5's browser target (AFK-2873), on the same `targets:` line: the share of
 * an install's people's page views that may break, as afk's error pages
 * catch a page breaking.
 *
 * ```
 * targets: Q5 0.1% of an install's page views broken
 * ```
 *
 * Null where the line signs none. `parseTargetsLine` reads no such part, nor
 * this any of its.
 */
export function parseBrowserTarget(content: string): number | null {
  const m = LINE.exec(content);
  if (!m) return null;
  for (const part of m[1].split(";")) {
    const browser = BROWSER.exec(part);
    if (browser) return Number(browser[1]) / 100;
  }
  return null;
}

/** The browser target where the register signs none: 0.1%, as AFK-2873 proposes it. */
export const BROWSER_TARGET = 0.001;

/** The browser target a product's accepted Quality register signs, else `BROWSER_TARGET`. */
export async function readBrowserTarget(productId: string, world?: TargetsWorld): Promise<{ target: number; signed: boolean }> {
  const w = world ?? (await import("./store/bound/docs"));
  const meta = await w.signedDocFor(productId, "tech_lead");
  const signed = meta?.acceptedAt ? parseBrowserTarget((await w.getDoc(meta.id))?.content ?? "") : null;
  return signed === null ? { target: BROWSER_TARGET, signed: false } : { target: signed, signed: true };
}

/**
 * The parts of a register's `targets:` line that set no target in any
 * parser (AFK-3674), such as `Q3 1 s p95`, which names a speed for a quality
 * no route target reads; null where the content has no `targets:` line.
 */
export function unreadTargetParts(content: string): string[] | null {
  const m = LINE.exec(content);
  if (!m) return null;
  return m[1]
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !setsTarget(part));
}

function setsTarget(part: string): boolean {
  const speed = SPEED.exec(part);
  if (speed) return /^Q[12]$/i.test(speed[1]);
  const errors = ERRORS.exec(part);
  if (errors) return errors[1].toUpperCase() === "Q5";
  return LANDING_TIME.test(part) || LANDING_LOST.test(part) || BROWSER.test(part);
}

export interface TargetsWorld {
  signedDocFor: (productId: string, role: "tech_lead") => Promise<DocMeta | null>;
  getDoc: (id: string) => Promise<{ content: string } | null>;
}

/** The product's signed targets, read from its accepted Quality register. */
export async function readQualityTargets(productId: string, world?: TargetsWorld): Promise<TargetsReading> {
  const w = world ?? (await import("./store/bound/docs"));
  const meta = await w.signedDocFor(productId, "tech_lead");
  if (!meta) return { ok: false, why: "the product has no Quality register" };
  if (!meta.acceptedAt) return { ok: false, why: "its Quality register isn't accepted" };
  const read = parseTargetsLine((await w.getDoc(meta.id))?.content ?? "");
  return read.ok ? read : { ok: false, why: `its Quality register: ${read.why}` };
}

export { targetWords } from "./target-words";
