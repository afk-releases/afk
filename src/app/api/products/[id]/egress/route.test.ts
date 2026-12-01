import { describe, expect, it, vi } from "vitest";

/** An allow-list entry's why past the most afk keeps is refused in words, never cut, and adds nothing (AFK-8984). */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-egress-route-"));
});

const { createProduct } = await import("@/lib/store/bound/products");
const { listEgressEntries } = await import("@/lib/store/bound/egress");
const { POST } = await import("./route");
const { WHY_MAX, tooLongWords } = await import("@/lib/typed-bounds");

describe("adding a host to the allow-list", () => {
  it("refuses a why past WHY_MAX in words, and adds nothing", async () => {
    const product = await createProduct(`Egress ${Math.random().toString(36).slice(2)}`);
    const post = (why: string) =>
      POST(new Request("http://afk.test/egress", { method: "POST", body: JSON.stringify({ action: "add", host: "app.localhost", entry: { mode: "tunnel" }, why }) }), { params: Promise.resolve({ id: product.id }) });
    const long = await post("w".repeat(WHY_MAX + 1));
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe(tooLongWords(WHY_MAX + 1, WHY_MAX));
    expect(await listEgressEntries(product.id)).toEqual([]);
  });
});
