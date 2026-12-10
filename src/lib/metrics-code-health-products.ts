import type { CodeHealthLanded, MainReading } from "./domain/code-health";
import { READING_NAMES } from "./code-health/record";
import type { CodeHealthFacts } from "./code-health/policies";
import { cleanShare } from "./code-health/share";
import type { CodeHealthLandedWeek, CodeHealthProductRow } from "./domain/metrics-code-health";
import type { Product } from "./domain/products";
import type { VerifyAskMark } from "./domain/verify-asks";
import { mainWeek } from "./metrics-code-health-main";
import type { Store } from "./store";

/**
 * Metrics' Code health *By product* (AFK-11279), at a client and at All: each
 * product's figures for the shown week, beside its own target, since the
 * products' targets can differ.
 */

/** What a product's policies say of Code health. */
export type ProductFacts = CodeHealthFacts;

interface ProductReads {
  facts: Map<string, ProductFacts>;
  landed: CodeHealthLanded[];
  asks: VerifyAskMark[];
  /** Each repo's newest settled reading by the shown week's end. */
  last: MainReading[];
  names: Map<string, Product>;
  inWeek: (iso: string) => boolean;
}

const counted = (counts: Record<string, number>) => counts[READING_NAMES.newOrChanged] !== undefined;

function addCounts(week: CodeHealthLandedWeek, counts: Record<string, number>): void {
  week.newOrChanged += counts[READING_NAMES.newOrChanged] ?? 0;
  week.missed += counts[READING_NAMES.smelly] ?? 0;
  week.explained += counts[READING_NAMES.explained] ?? 0;
  week.filesUnread += counts[READING_NAMES.unread] ?? 0;
}

/**
 * Landed functions summed from landed landings' runs: a run with no reading
 * counts apart, and one kept before the count of new or changed functions
 * began counts nowhere.
 */
export function landedWeek(rows: readonly CodeHealthLanded[]): CodeHealthLandedWeek {
  const week: CodeHealthLandedWeek = { newOrChanged: 0, missed: 0, explained: 0, noReading: 0, filesUnread: 0, share: null };
  for (const { counts } of rows) {
    if (counts === null) week.noReading++;
    else if (counted(counts)) addCounts(week, counts);
  }
  week.share = cleanShare({ [READING_NAMES.newOrChanged]: week.newOrChanged, [READING_NAMES.smelly]: week.missed });
  return week;
}

function rowOf(id: string, r: ProductReads, client: string): CodeHealthProductRow {
  const mine = <T extends { productId: string }>(x: T) => x.productId === id;
  const landed = landedWeek(r.landed.filter((l) => mine(l) && r.inWeek(l.at)));
  const facts = r.facts.get(id)!;
  const asks = r.asks.filter((a) => mine(a) && r.inWeek(a.askedAt));
  return {
    productId: id,
    name: r.names.get(id)?.name ?? "Unknown product",
    client,
    adopted: facts.adopted,
    target: facts.target,
    newOrChanged: landed.newOrChanged,
    missed: landed.missed,
    explained: landed.explained,
    share: landed.share,
    refused: facts.adopted ? asks.filter((a) => a.refusedForHealth).length : null,
    pastLimit: mainWeek(r.last.filter(mine))?.pastLimit ?? null,
  };
}

/** A row for each product in scope whose records have begun, most landed first. */
export async function byProductOf(deps: Pick<Store, "listClients">, r: ProductReads): Promise<CodeHealthProductRow[]> {
  const clients = new Map((await deps.listClients()).map((c) => [c.id, c.name]));
  const rows = [...r.facts.keys()].map((id) => rowOf(id, r, clients.get(r.names.get(id)?.clientId ?? "") ?? ""));
  return rows.sort((a, b) => b.newOrChanged - a.newOrChanged || a.name.localeCompare(b.name));
}
