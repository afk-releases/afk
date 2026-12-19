import type { Landing } from "./domain/chrome-status";
import type { AlertReading } from "./store/alert-poll";
import { DOCS_BRANCH, DOCS_REF, docsRefusedKey, LANDER_SWEEP_MS, readDocsRefusal, type DocsRefusal } from "./docs-export";

/**
 * A docs export the lander keeps refusing (AFK-1728). The lander re-exports
 * a product's documents into `docs/store/` on main every sweep
 * (`syncDocsStore`, AFK-1463), as a landing a public repo's guard judges like
 * any other. From 20 to 23 Oct 2026 every export of afk's was refused,
 * because two documents named another client's cell. That was 59 refused
 * landings, said only on the console, so main carried stale copies for three
 * days and nobody knew.
 *
 * So a `docs_export` source on the product reads one alert group per repo
 * from its own records: bad while the lander remembers a refused export
 * (`docsRefusedKey`, set where the guard or a check refuses one, and cleared
 * once an export lands or the store is back in step with main), unless a
 * later export has landed since, or exports have been refused for less than
 * {@link DOCS_EXPORT_GRACE_MS} (AFK-9408); good otherwise. While a newer export waits
 * its turn, the group still names the refusal's time and findings, and says
 * since when the newer one has waited (AFK-4469). The ops manager's alert poll wakes on it as
 * on any group, with the refusal's findings, which name a file and a line,
 * never the term. The lander makes the source the first time it refuses an
 * export, so a product whose export never failed carries none.
 */

/** The `docs_export` source's label on its product. */
export const DOCS_EXPORT_SOURCE_LABEL = "docs/store export refused";

/** The alert group's key for a repo's export. */
export const docsExportGroupKey = (repoName: string) => `docs_export:${repoName}`;

const RUNBOOK =
  "Main's docs/store/ stays at its last landed export until an export lands, so the published repo carries stale copies of the product's documents. Each finding names a file under docs/store/ and its line. The file is a document in this product's store, named by its title (README.md is the index of titles): find it with search_docs, and reword the named place with edit_doc. Another client's name belongs in that client's own tree, or in a document the export leaves out, never in one it publishes. Nothing is done on the repo itself: the lander's next sweep, within 10 minutes, exports the store again and lands it, and this group reads good once it has.";

/**
 * How long a run of refused exports reads good: the sweep's interval, after
 * which the next export is staged, and a margin for it to land. A refusal
 * the next export clears (a race, a gitleaks error, a push refused once)
 * never reads bad, and so never wakes the ops manager; one that stands
 * reads bad from then, and the alert poll's own persistence follows. Grows
 * with the sweep, so a slower sweep never makes every cleared refusal wake.
 */
export const DOCS_EXPORT_MARGIN_MS = 5 * 60_000;
export const DOCS_EXPORT_GRACE_MS = LANDER_SWEEP_MS + DOCS_EXPORT_MARGIN_MS;

const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);

/** What a repo's export reading reads: its newest export landing, the export the lander last refused, and that refusal's landing. */
export interface DocsExportRecord {
  newest: Landing | null;
  refused: DocsRefusal | null;
  refusedLanding?: Landing | null;
}

/**
 * What a repo's export reads at `now`, from its {@link DocsExportRecord};
 * null where it has never exported. A refusal an earlier lander kept as a
 * bare hash names no landing, so the newest export stands in for it where
 * it failed, and one kept with no `since` runs from its own time.
 */
export function docsExportReading(repoName: string, { newest, refused, refusedLanding = null }: DocsExportRecord, now: Date): AlertReading | null {
  if (!newest) return null;
  const groupKey = docsExportGroupKey(repoName);
  const landedSince = newest.state === "landed" || newest.state === "nothing";
  if (refused === null || landedSince) {
    return { groupKey, label: `${repoName}'s docs/store export isn't refused`, bad: false, details: { repo: repoName } };
  }
  const refusal = refusalOf(newest, refusedLanding);
  const streak = refused.since ?? refusal.since;
  const at = `${repoName}'s docs/store export refused at ${hhmm(refusal.since)} UTC`;
  if (now.getTime() - Date.parse(streak) < DOCS_EXPORT_GRACE_MS) {
    return { groupKey, label: `${at}; the next export is due`, bad: false, details: { repo: repoName, refusedAt: refusal.since, refusedSince: streak } };
  }
  const waited = refusal.waiting ? `; a newer export has waited since ${hhmm(refusal.waiting.createdAt)} UTC` : "";
  return { groupKey, label: `${at}${waited}`, bad: true, details: refusalDetails(repoName, newest, refusal, streak) };
}

/** A refusal still standing: the landing that failed, when, and a newer export waiting behind it. */
interface StandingRefusal {
  failed: Landing | null;
  since: string;
  waiting: Landing | null;
}

function refusalOf(newest: Landing, refusedLanding: Landing | null): StandingRefusal {
  const failed = refusedLanding?.state === "failed" ? refusedLanding : newest.state === "failed" ? newest : null;
  const since = failed?.endedAt ?? newest.createdAt;
  if (!failed || newest.id === failed.id) return { failed, since, waiting: null };
  const queued = newest.state === "queued" || newest.state === "running";
  return { failed, since, waiting: queued ? newest : null };
}

function refusalDetails(repoName: string, newest: Landing, { failed, since, waiting }: StandingRefusal, streak: string): Record<string, unknown> {
  const result = failed?.result;
  return {
    repo: repoName,
    refusedAt: since,
    refusedSince: streak,
    landing: failed?.id ?? newest.id,
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.public ? { findings: result.public } : {}),
    ...(result?.checks ? { checks: result.checks } : {}),
    ...(waiting ? { waiting: waiting.id, waitingSince: waiting.createdAt } : {}),
    runbook: RUNBOOK,
  };
}

/** Each of a product's repos on the lander whose export has a landing, read from the store now. */
export async function docsExportReadings(productId: string, now: Date): Promise<AlertReading[]> {
  const { getLanding, newestLandingOf } = await import("./store/bound/landings");
const { getProduct } = await import("./store/bound/products");
const { getSetting } = await import("./store/bound/settings");
  const product = await getProduct(productId);
  if (!product) return [];
  const out: AlertReading[] = [];
  for (const repo of product.repos) {
    if (!repo.lander) continue;
    const [newest, refused] = await Promise.all([
      newestLandingOf(product.id, repo.name, DOCS_REF, DOCS_BRANCH),
      getSetting(docsRefusedKey(product.id, repo.name)),
    ]);
    const refusal = readDocsRefusal(refused);
    const refusedLanding = refusal?.landing ? await getLanding(refusal.landing) : null;
    const reading = docsExportReading(repo.name, { newest, refused: refusal, refusedLanding }, now);
    if (reading) out.push(reading);
  }
  return out;
}

/** The `docs_export` source on a product, made once per process; a source someone disabled stays disabled. */
const made = new Map<string, Promise<void>>();
export function ensureDocsExportSource(productId: string): Promise<void> {
  let p = made.get(productId);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("./store/bound/alert-poll");
      await upsertAlertSource({ productId, kind: "docs_export", label: DOCS_EXPORT_SOURCE_LABEL });
    })();
    // Failed: tried again at the next refusal.
    p.catch(() => void made.delete(productId));
    made.set(productId, p);
  }
  return p;
}
