import { describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { getDesignPdf, publishDesign, putDesignPdf } from "./store/bound/designs";
import { createProduct } from "./store/bound/products";
import { backfillDesignPdfs } from "./design-pdf-backfill";
import type { renderStills } from "./design-stills";

const manifest = (title: string) => ({
  title,
  boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }],
  notes: [],
});

describe("the design PDF backfill (AFK-973)", () => {
  it("prints each version that has no PDF, PDF only, and leaves one that fails until the next boot", async () => {
    const product = await createProduct(`Backfill ${Math.random()}`);
    const publish = async (title: string, designId?: string) =>
      publishDesign({ designId, owner: designId ? undefined : { productId: product.id }, manifest: manifest(title), files: [], note: "x", sessionId: null });
    const { design: had } = await publish("had");
    await putDesignPdf(had.id, 1, Buffer.from("already"));
    const { design: old } = await publish("old");
    await publish("old v2", old.id);
    const { design: broken } = await publish("broken");
    const render = vi.fn<typeof renderStills>(async (v, _s, _o, want) => {
      expect(want).toEqual({ stills: false, pdf: true });
      const ok = v.manifest.title !== "broken";
      return { stills: [], heights: [], missing: [], via: "launched", pdf: ok ? Buffer.from(`pdf ${v.manifest.title}`) : null, noPdf: ok ? null : "a board never loaded" };
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      const first = await backfillDesignPdfs(render);
      expect(first.failed).toBe(1);
      expect(first.printed).toBeGreaterThanOrEqual(2);
      expect((await getDesignPdf(old.id, 1))?.toString()).toBe("pdf old");
      expect((await getDesignPdf(old.id, 2))?.toString()).toBe("pdf old v2");
      expect((await getDesignPdf(had.id, 1))?.toString()).toBe("already");
      expect(await getDesignPdf(broken.id, 1)).toBeNull();
      expect(render.mock.calls.some(([v]) => v.designId === had.id)).toBe(false);
      render.mockClear();
      expect(await backfillDesignPdfs(render)).toEqual({ printed: 0, failed: 0 });
      expect(render).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
