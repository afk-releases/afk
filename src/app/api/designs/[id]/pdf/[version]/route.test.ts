import { describe, expect, it } from "vitest";
import { deleteDesign, getDesignPdf, publishDesign, putDesignPdf } from "@/lib/store/bound/designs";
import { createProduct } from "@/lib/store/bound/products";
import { GET } from "./route";

describe("a design's PDF on the board's origin (AFK-973)", () => {
  it("downloads as a stored file, named after the design's title and version, and goes with its design", async () => {
    const product = await createProduct(`PDFs ${Math.random()}`);
    const { design } = await publishDesign({
      owner: { productId: product.id },
      manifest: { title: "Garden — planner", boards: [{ file: "a.html", title: "A", frame: "desk", w: 10, h: 10 }], notes: [] },
      files: [],
      note: "x",
      sessionId: null,
    });
    const ask = (version: string) => GET(new Request("http://x/"), { params: Promise.resolve({ id: design.id, version }) });
    expect((await ask("1")).status).toBe(404);
    await putDesignPdf(design.id, 1, Buffer.from("%PDF-1.7"));
    const res = await ask("1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Garden - planner v1.pdf"');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("%PDF-1.7");
    expect((await ask("2")).status).toBe(404);
    expect((await ask("x")).status).toBe(404);
    await deleteDesign(design.id);
    expect(await getDesignPdf(design.id, 1)).toBeNull();
  });
});
