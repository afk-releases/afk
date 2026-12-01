/**
 * An epic's colour (AFK-617, ADR 0053): twelve, assigned once and stored on
 * the epic, recolourable by a person. Plain values, no store, so the
 * migration's backfill, `createEpic`, the PATCH route and the browser's pill
 * all read the same ring.
 *
 * It replaced the ref's number mod 6 (AFK-185), which stopped telling epics
 * apart once Backlog and Activity showed every product at once: 26 live epics
 * on six hues put eight on red. Assignment keeps a product's live epics
 * distinct for as long as it has twelve or fewer, where any hash would only
 * make collisions rarer.
 *
 * **The ring.** The six Mocha fills the ring had, light, with crust on them,
 * alternating with six deep ones off Catppuccin with white on them, the way
 * Jira's epic lozenges are — so epics made one after another differ in
 * lightness as well as hue. Order is the last tie-break and nothing else; a
 * row stores the name, so the ring can be reordered without remapping rows.
 * Peach and mauve stay out: on a card they mean needs-you and working.
 * The deep orange and purple are far enough from them to be allowed.
 */
export const EPIC_COLOURS = [
  "red",
  "petrol",
  "yellow",
  "indigo",
  "green",
  "orange",
  "blue",
  "olive",
  "pink",
  "slate",
  "teal",
  "purple",
] as const;

export type EpicColour = (typeof EPIC_COLOURS)[number];

export function isEpicColour(value: unknown): value is EpicColour {
  return typeof value === "string" && (EPIC_COLOURS as readonly string[]).includes(value);
}

/** A colour as a person reads it — the swatch's name. */
export function epicColourName(colour: EpicColour): string {
  return colour[0].toUpperCase() + colour.slice(1);
}

/** How many epics wear each colour. A colour absent from the map is worn by none. */
export type ColourCounts = Partial<Record<EpicColour, number>>;

/** Count the colours in a list — the input `pickEpicColour` takes. */
export function countColours(colours: Iterable<EpicColour>): ColourCounts {
  const out: ColourCounts = {};
  for (const c of colours) out[c] = (out[c] ?? 0) + 1;
  return out;
}

/**
 * The colour a new epic takes — the one place the rule lives. Of the ring:
 * the one fewest of its product's live epics wear; on a tie, the one fewest
 * live epics across every product wear; on a further tie, the first in ring
 * order. A live epic is one with at least one open member.
 */
export function pickEpicColour(counts: { product: ColourCounts; all: ColourCounts }): EpicColour {
  let best: EpicColour = EPIC_COLOURS[0];
  for (const c of EPIC_COLOURS) {
    const byProduct = (counts.product[c] ?? 0) - (counts.product[best] ?? 0);
    const byAll = (counts.all[c] ?? 0) - (counts.all[best] ?? 0);
    if (byProduct < 0 || (byProduct === 0 && byAll < 0)) best = c;
  }
  return best;
}

/** What a dead epic took at the backfill: the ring by its ref's number, mod twelve. */
export function epicColourByRef(ref: string): EpicColour {
  const n = /(\d+)$/.exec(ref);
  return EPIC_COLOURS[n ? Number(n[1]) % EPIC_COLOURS.length : 0];
}
