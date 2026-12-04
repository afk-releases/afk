/**
 * A case's own tool catalogue, committed as an overlay on the shared one
 * (AFK-12919). `claude plugin eval` reads a case's
 * `mocks/harness/_tools.json` whole, in place of the suite's shared
 * `mocks/harness/_tools.json`, yet a case's differs from the shared one
 * only in the one to three tools it swaps or adds. So the generator commits
 * `<case>/tools-overlay.json`, those tools alone, beside the case's
 * `mocks/`, and the whole catalogue a run reads is assembled from the two
 * before `claude plugin eval` starts: by `npm run eval:gen`, which
 * `scripts/eval.ts` runs first, or alone by
 * `npx tsx scripts/gen-eval-suite.mts --assemble`. The whole is never
 * committed, and git ignores it.
 *
 * Pure: nothing here reads the store or the disk.
 */

/** Where the suite's shared catalogue sits, and a case's whole one under its own directory. */
export const CATALOGUE = "mocks/harness/_tools.json";

/** A case's overlay, beside its `mocks/` and out of `mocks/harness/`, whose top level the CLI reads as responders. */
export const OVERLAY = "tools-overlay.json";

/** Whether a path under the suite's root is a case's whole catalogue, the assembled file git ignores. */
export const isCaseCatalogue = (path: string): boolean => /^[^/]+\/mocks\/harness\/_tools\.json$/.test(path);

type Tool = { name: string };

const tools = (text: string): Tool[] => (JSON.parse(text) as { tools: Tool[] }).tools;

const catalogueText = (list: Tool[]): string => `${JSON.stringify({ tools: list }, null, 2)}\n`;

/**
 * The whole catalogue a case's run reads: the shared list in its order, each
 * tool the overlay names in its place, then the overlay's tools the shared
 * list lacks, in the overlay's order.
 */
export function assembleCatalogue(shared: string, overlay: string): string {
  const own = tools(overlay);
  const byName = new Map(own.map((t) => [t.name, t] as const));
  const base = tools(shared);
  return catalogueText([...base.map((t) => byName.get(t.name) ?? t), ...own.filter((t) => !base.some((s) => s.name === t.name))]);
}

/**
 * The overlay that assembles to `whole`: each of its tools that differs
 * from the shared one of the same name, or that the shared list lacks.
 * Throws where no overlay assembles to it byte for byte, such as a whole
 * that drops or reorders a shared tool.
 */
export function overlayOf(shared: string, whole: string, where: string): string {
  const base = new Map(tools(shared).map((t) => [t.name, JSON.stringify(t)] as const));
  const overlay = catalogueText(tools(whole).filter((t) => base.get(t.name) !== JSON.stringify(t)));
  if (assembleCatalogue(shared, overlay) !== whole) {
    throw new Error(`${where}: its catalogue isn't the shared one with tools swapped in place or added at the end, so no overlay assembles to it`);
  }
  return overlay;
}

/**
 * The suite's files with each case's whole catalogue replaced by its
 * overlay, and the wholes by path, `catalogues`, which the generator writes
 * uncommitted and the suite's test assembles against.
 */
export function withOverlays(files: Map<string, string>): { suite: Map<string, string>; catalogues: Map<string, string> } {
  const shared = files.get(CATALOGUE);
  const wholes = new Map([...files].filter(([path]) => isCaseCatalogue(path)));
  if (wholes.size > 0 && shared === undefined) throw new Error(`a case has a catalogue of its own, and the suite has no shared ${CATALOGUE}`);
  const out = new Map([...files].filter(([path]) => !isCaseCatalogue(path)));
  for (const [path, whole] of wholes) {
    const dir = path.slice(0, -CATALOGUE.length - 1);
    out.set(`${dir}/${OVERLAY}`, overlayOf(shared!, whole, dir));
  }
  return { suite: out, catalogues: wholes };
}
