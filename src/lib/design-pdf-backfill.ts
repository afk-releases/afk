import type { ClockSpec } from "./clock";
import { designVersionsWithoutPdf, getDesignVersion, putDesignPdf } from "./store/bound/designs";
import { designPort } from "./design-origin";
import { renderStills } from "./design-stills";
import { onHub } from "./hub";
import { log } from "./log";

/**
 * The PDF backfill (AFK-973): every design version with no PDF gets one,
 * printed as `publish_design` prints a new one — the board's own design
 * origin, in a headless browser afk launches. That is every version published
 * before PDFs were, and any whose print failed at publish (no browser, a
 * board that never loaded).
 *
 * Never on a hub: a print runs the boards' agent-written pages, which only
 * ever run where the sessions do (ADR 0066). Hourly, and one version at a
 * time; a version that fails is left alone until the next boot, so a board
 * that cannot print is not relaunched every hour.
 */
export const DESIGN_PDF_BACKFILL_MS = 60 * 60 * 1000;

const failed = new Set<string>();

/** Print every version that lacks its PDF; how many were printed, and how many could not be. */
export async function backfillDesignPdfs(
  render: typeof renderStills = renderStills,
): Promise<{ printed: number; failed: number }> {
  let printed = 0;
  let missed = 0;
  for (;;) {
    const due = (await designVersionsWithoutPdf(failed.size + 20)).filter((v) => !failed.has(`${v.designId}@${v.version}`));
    if (due.length === 0) return { printed, failed: missed };
    for (const { designId, version } of due) {
      const v = await getDesignVersion(designId, version);
      const out = v ? await render(v, null, {}, { stills: false, pdf: true }) : null;
      if (out?.pdf) {
        await putDesignPdf(designId, version, out.pdf);
        printed++;
      } else {
        failed.add(`${designId}@${version}`);
        missed++;
        log.warn("design-pdf-backfill", `design ${designId} v${version} has no PDF: ${out?.noPdf ?? "the version is gone"}`);
      }
    }
  }
}

/**
 * The backfill's clock, the dev server's: hourly, once the design origin is listening.
 * The origin binds a moment after boot, so a look before it asks again in 5 s.
 */
export const designPdfBackfillClock: ClockSpec = {
  name: "design PDF backfill",
  everyMs: DESIGN_PDF_BACKFILL_MS,
  first: 5_000,
  on: "dev",
  tick: async () => {
    if (designPort() === null) return { againInMs: 5_000 };
    const { printed, failed: n } = await backfillDesignPdfs();
    if (printed || n) log.info("design-pdf-backfill", `design PDF backfill: printed ${printed}${n ? `, ${n} could not be` : ""}`);
  },
};
