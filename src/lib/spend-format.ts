import type { SpendFigure } from "./domain/chrome-status";

/** Whole dollars and cents, no more — `$178.87`, `$0.42`. */
export function formatUsd(n: number): string {
  if (n > 0 && n < 0.005) return "<$0.01";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A month's credits, as many as Kiro's own figures show them: "412 credits", "1 credit", "0.5 credits". */
export function formatCredits(n: number): string {
  const r = Math.round(n * 10) / 10;
  const shown = Number.isInteger(r) ? r.toLocaleString("en-GB") : r.toLocaleString("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${shown} ${r === 1 ? "credit" : "credits"}`;
}

/** A Kiro seat with no cap's month (AFK-7193), in place of a share: "32.3 credits used", or none read since its reset. */
export function uncappedFigure(uncapped: { used: number | null }): string {
  return uncapped.used === null ? "No credits read yet" : `${formatCredits(uncapped.used)} used`;
}

/** One decimal under ten, whole above — `5.3`, `12`. */
export const formatPercent = (n: number) => (Math.abs(n) < 10 ? n.toFixed(1) : Math.round(n).toString());

/**
 * The words after the dollars on a spend line: `5 sessions` (AFK-318). The
 * line is dollars only since AFK-914 — a subscription's share of its limit
 * lives on Settings › Claude accounts and the status bar's meter — so all
 * that follows is the session count, left off where a figure names none (an
 * eval run alone) or the caller wants none.
 */
export function spendRest(figure: SpendFigure, opts: { sessions: boolean }): string {
  if (!opts.sessions || figure.sessions === 0) return "";
  return `${figure.sessions} ${figure.sessions === 1 ? "session" : "sessions"}`;
}
