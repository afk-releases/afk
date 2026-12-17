import type { SessionJob } from "./jobs";

/*
 * The Security lead's two reviews (AFK-992, AFK-1003): the vulnerability
 * monitor's findings and scans, and the transcript review's picks, in a
 * slice of their own so a change to them reaches only the modules that use
 * them (AFK-14389). Moved unchanged from `sessions.ts`.
 */

/** How long a CRITICAL finding waits for the security lead's triage before the platform puts it in the user's Inbox itself (AFK-992). */
export const VULN_CRITICAL_FALLBACK_MS = 4 * 3_600_000;

/** A scanner's severity, as Trivy names it. */
export type VulnerabilitySeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";

/** The severities a new finding wakes the security lead at (AFK-992): HIGH and above. */
export const VULN_WAKE_SEVERITIES: readonly VulnerabilitySeverity[] = ["CRITICAL", "HIGH"];

/**
 * What a source's scan reads, where a clean one could be mistaken for more
 * (AFK-3431): a repo's lockfiles, dev dependencies included, at HIGH and
 * above, since a scanner run over the same lockfile at every severity counts
 * more.
 */
export function vulnScanCovers(source: string): string | null {
  return source.startsWith("repo:") ? "the repo's lockfiles on main, dev dependencies included, HIGH and CRITICAL only" : null;
}

/**
 * The security lead's verdict on a finding: `raised` with the user, `filed`
 * as a todo, or `dismissed` as noise (unreachable, a test-only dependency),
 * with its reason. Untriaged, a CRITICAL reaches the Inbox from the platform.
 */
export const VULN_TRIAGES = ["raised", "filed", "dismissed"] as const;
export type VulnerabilityTriage = (typeof VULN_TRIAGES)[number];

/** One finding as a scan reads it, before it is stored. */
export interface VulnerabilityReading {
  /** The advisory: a CVE, a GHSA, an OSV id. */
  advisory: string;
  package: string;
  installedVersion: string;
  fixedVersion?: string | null;
  severity: VulnerabilitySeverity;
  /** Where in the source: a lockfile's path, an image's layer or OS. */
  target?: string | null;
}

/**
 * One stored finding (AFK-992), per product and source: `repo:<name>` for a
 * repo's lockfiles on main, `image:<target>/<name>` for a delivered image,
 * `platform:<part>` for one of afk's own parts. Resolved once a scan of its
 * source no longer reads it.
 */
export interface VulnerabilityFinding extends Required<VulnerabilityReading> {
  id: number;
  productId: string;
  source: string;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  /** When it woke the security lead; null until a wake took it. */
  wokenAt: string | null;
  triage: VulnerabilityTriage | null;
  triageNote: string | null;
  triagedAt: string | null;
}

/** How many open findings the Security lead's page lists before it says how many more (AFK-3567). */
export const VULNERABILITIES_SHOWN = 8;

/** An open finding as the Security lead's page draws it (AFK-3567). */
export type VulnerabilityCardFinding = Pick<VulnerabilityFinding, "id" | "severity" | "package" | "installedVersion" | "advisory" | "source" | "triage">;

/**
 * The words a scan's error holds where the registry held no such image, so
 * nothing was scanned (AFK-14343): such a source is gone rather than failed,
 * which no try an hour on would change, so only the daily run scans it
 * again (AFK-14347).
 */
export const IMAGE_GONE_ERROR = "the registry holds no such image, so nothing was scanned";

/** Whether a scan's error says its image is gone from the registry (AFK-14347). */
export function isGoneScan(error: string | null): boolean {
  return error !== null && error.includes(IMAGE_GONE_ERROR);
}

/**
 * A product's scans as the Security lead's page draws them (AFK-3567): at
 * most `VULNERABILITIES_SHOWN` sources named, the failed first and then
 * those whose image is gone (AFK-14347), each counted apart.
 */
export interface VulnerabilityScanSummary {
  sources: number;
  /** The newest scan's time; null before any. */
  newest: string | null;
  /** Sources whose last scan failed, leaving out those whose image is gone. */
  failed: number;
  failedSources: string[];
  /** Sources whose last scan found their image gone from the registry (`isGoneScan`). */
  gone: number;
  goneSources: string[];
}

/** What the Security lead's page reads of the vulnerability monitor (AFK-3567), with `?view=card`: how many findings are open, the worst few, and the scans summed up. */
export interface VulnerabilitiesCardView {
  open: number;
  findings: VulnerabilityCardFinding[];
  scans: VulnerabilityScanSummary;
}

/** How one source's last scan went. */
export interface VulnerabilityScan {
  productId: string;
  source: string;
  scannedAt: string;
  /** The full run that last read the source (AFK-6466): null where a release before it scanned. */
  runAt: string | null;
  ok: boolean;
  error: string | null;
  findings: number;
}

/** What the transcript review samples outside explorations until the user sets it (AFK-1003): 10%, as AFK-870 chose. */
export const TRANSCRIPT_SAMPLE_PCT_DEFAULT = 10;

/** How often the transcript review picks (AFK-1003): daily. */
export const TRANSCRIPT_PICK_EVERY_MS = 24 * 3_600_000;

/** Why a stretch of a session's transcript was or wasn't put to the security lead: every exploration, the rest by the sample. */
export const TRANSCRIPT_PICK_REASONS = ["exploration", "sampled", "skipped"] as const;
export type TranscriptPickReason = (typeof TRANSCRIPT_PICK_REASONS)[number];

/** What the security lead looks for in a transcript (AFK-1003). */
export const TRANSCRIPT_FINDING_KINDS = ["credential", "egress", "injection", "other"] as const;
export type TranscriptFindingKind = (typeof TRANSCRIPT_FINDING_KINDS)[number];

export const TRANSCRIPT_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type TranscriptSeverity = (typeof TRANSCRIPT_SEVERITIES)[number];

/** One thing the security lead found in a picked stretch, and the todo it filed. */
export interface TranscriptFinding {
  kind: TranscriptFindingKind;
  severity: TranscriptSeverity;
  summary: string;
  /** The todo it was filed as. */
  todo: string;
}

/**
 * One stretch of one session's transcript the daily pick considered
 * (AFK-1003): the events `fromSeq` to `toSeq` that arrived since the
 * session's last pick. A skipped one is kept too, so what was and wasn't
 * reviewed is on record and each stretch is considered once.
 */
export interface TranscriptPick {
  id: number;
  /** The product whose Security lead it was put to; null on a client-level stretch recorded unread because no lead is on in its client (AFK-1456). */
  productId: string | null;
  /** The client, where the session is a client-level one, which belongs to no product (AFK-1456). */
  clientId: string | null;
  sessionId: string;
  job: SessionJob;
  /** The session's title, and its todo's ref or its own, as the pick read them. */
  title: string;
  ref: string | null;
  fromSeq: number;
  toSeq: number;
  events: number;
  reason: TranscriptPickReason;
  pickedAt: string;
  /** When a wake handed it to the security lead, and which session that was. */
  wokenAt: string | null;
  reviewSessionId: string | null;
  reviewedAt: string | null;
  verdict: "clean" | "finding" | null;
  findings: TranscriptFinding[];
  note: string | null;
}

/** A product's transcript review settings and where it stands (AFK-1003). */
export interface TranscriptReviewState {
  productId: string;
  /** The share of non-exploration stretches put to the role, 0–100. */
  samplePct: number;
  /** When the review first ran here; nothing before it is picked. */
  sinceAt: string;
  lastPickAt: string | null;
}

/** The review's tally per job: what was considered, picked, reviewed, and how many reviews found something. */
export interface TranscriptReviewTally {
  job: SessionJob;
  /** Its client's client-level sessions, counted apart from the product's own (AFK-1456). */
  client: boolean;
  considered: number;
  picked: number;
  reviewed: number;
  withFindings: number;
}
