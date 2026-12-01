import { describe, expect, it } from "vitest";
import { publishDesign, putDesignStills } from "@/lib/store/bound/designs";
import { createProduct } from "@/lib/store/bound/products";
import { STORED_FILE_CSP } from "@/lib/stored-file-headers";
import { GET } from "./route";

describe("a design's still on the board's origin (AFK-846)", () => {
  it("is served as every stored file is: inline only as a PNG, nosniff, sandboxed", async () => {
    const product = await createProduct(`Stills ${Math.random()}`);
    const { design } = await publishDesign({
      owner: { productId: product.id },
      manifest: { title: "T", boards: [{ file: "s/a b.html", title: "A", frame: "desk", w: 10, h: 10 }], notes: [] },
      files: [],
      note: "x",
      sessionId: null,
    });
    await putDesignStills(design.id, 1, [{ board: "s/a b.html", mediaType: "image/png", bytes: Buffer.from("png") }]);
    // Next hands the route its segments decoded once; the route never decodes again (AFK-1155).
    const ask = (version: string, board: string[]) =>
      GET(new Request("http://x/"), { params: Promise.resolve({ id: design.id, version, board }) });
    const res = await ask("1", ["s", "a b.html"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("png");
    expect((await ask("2", ["s", "a b.html"])).status).toBe(404);
    expect((await ask("x", ["a.html"])).status).toBe(404);
  });
});
