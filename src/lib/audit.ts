import { format } from "date-fns/format";
import { midnightOn, wallClock } from "./board-calendar";
import type { AuditDecision, AuditKind } from "./domain/delivery-chains";

/**
 * Audit (AFK-1041, ADR 0079): every decision a person made, with the role
 * or approver group they made it as and where it came from, as they stood
 * then. One page at every scope, beside Spend and Metrics, cut by person,
 * kind and month: the page shows the newest `AUDIT_SHOWN`, and its Export
 * gives every decision the cut holds as CSV or JSON.
 */

/** Audit's kinds, as its filter names them. */
export const AUDIT_KIND_LABEL: Record<AuditKind, string> = {
  approval: "Approvals",
  acceptance: "Policy acceptances",
  install: "Installs",
  held: "Held settings",
  answer: "Answers",
  permission: "Permissions",
  role: "Roles",
  setting: "Settings",
  override: "Gate overrides",
  kill_switch: "Kill switch",
  journey: "Journeys",
  still: "Stills",
  export: "Exports",
  purge: "Purges",
  request: "Requests",
};

export const AUDIT_KINDS = Object.keys(AUDIT_KIND_LABEL) as AuditKind[];

/**
 * How many decisions the page shows, newest first, saying how many more the
 * cut holds, which Export gives whole (AFK-8984): 500 keeps a month of answers,
 * about 1,550 characters a row on the board, under the 1 MB a page's read may send.
 */
export const AUDIT_SHOWN = 500;

/**
 * A month's window from `YYYY-MM`, cut at the board's midnight as every
 * period the board counts is (board-calendar.ts); the board's current month
 * for anything else.
 */
export function monthWindow(month: string | null, now = new Date()): { month: string; since: string; until: string } {
  const m = month && /^(\d{4})-(\d{2})$/.exec(month);
  const today = wallClock(now);
  const year = m ? Number(m[1]) : today.y;
  const index = m ? Number(m[2]) : today.m;
  const first = new Date(Date.UTC(year, index - 1, 1));
  const y = first.getUTCFullYear();
  const mo = first.getUTCMonth() + 1;
  return { month: `${y}-${String(mo).padStart(2, "0")}`, since: midnightOn(y, mo, 1).toISOString(), until: midnightOn(y, mo + 1, 1).toISOString() };
}

/** One row as the page and both exports carry it. */
export interface AuditRow {
  at: string;
  who: string;
  personId: string | null;
  as: string;
  source: string;
  kind: AuditKind;
  what: string;
  on: string | null;
  policy: string | null;
  policyAcceptedAt: string | null;
}

export function auditRow(d: AuditDecision): AuditRow {
  return {
    at: d.at,
    who: d.personName,
    personId: d.person?.id ?? null,
    as: d.asRole,
    source: d.asSource,
    kind: d.kind,
    what: d.what,
    on: d.on,
    policy: d.policyDocId,
    policyAcceptedAt: d.policyAcceptedAt,
  };
}

const CSV_COLUMNS: [keyof AuditRow, string][] = [
  ["at", "When"],
  ["who", "Who"],
  ["as", "As"],
  ["source", "Source"],
  ["kind", "Kind"],
  ["what", "What"],
  ["on", "On"],
  ["policy", "Policy"],
  ["policyAcceptedAt", "Policy accepted"],
];

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  // A cell a spreadsheet would read as a formula is quoted as text.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The rows as CSV, a header line first, in their order. */
export function auditCsv(rows: AuditRow[]): string {
  return auditCsvHead() + auditCsvLines(rows);
}

/** The CSV's header line, which an export streamed a page at a time sends first (AFK-8984). */
export function auditCsvHead(): string {
  return CSV_COLUMNS.map(([, h]) => h).join(",") + "\r\n";
}

/** One page of rows as the CSV's lines. */
export function auditCsvLines(rows: AuditRow[]): string {
  return rows.map((r) => CSV_COLUMNS.map(([k]) => csvCell(r[k])).join(",") + "\r\n").join("");
}

/** An export's file name: `afk-audit-<scope>-<month>.<ext>`, or `afk-changes-…` for the record of changes (AFK-3776). */
export function exportName(scope: string, month: string, ext: "csv" | "json" | "html", what: "audit" | "changes" = "audit"): string {
  const slug = scope.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "all-clients";
  return `afk-${what}-${slug}-${month}.${ext}`;
}

/** "October 2026", as the month filter reads. */
export function monthLabel(month: string): string {
  return format(new Date(`${month}-01T12:00:00Z`), "MMMM yyyy");
}
