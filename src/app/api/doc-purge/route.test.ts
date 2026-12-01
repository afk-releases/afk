import { describe, expect, it } from "vitest";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createDoc, deleteDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { latestDocVersion } from "@/lib/store/bound/doc-versions";
import { listDecisions } from "@/lib/store/bound/audit";

const { GET, POST } = await import("./route");

/**
 * *Purge a deleted document* (AFK-6802): a person's alone, and only a
 * deleted document's. This store is no hub, so the one person is the Mac's.
 */

let n = 0;

const as = (who: string | null): Record<string, string> => (who ? { [PERSON_HEADER]: who } : {});
const lookUp = (id: string, who: string | null = null) => GET(new Request(`http://x/api/doc-purge?id=${id}`, { headers: as(who) }));
const purge = (id: string, who: string | null = null) =>
  POST(new Request("http://x/api/doc-purge", { method: "POST", headers: { "Content-Type": "application/json", ...as(who) }, body: JSON.stringify({ id }) }));

async function aDeletedDoc() {
  const product = await createProduct(`Purged ${++n}`);
  const doc = await createDoc({ productId: product.id }, `Leaked ${n}`, "rows that belong elsewhere");
  return { product, doc };
}

describe("/api/doc-purge", () => {
  it("refuses every machine, a session's runner and a driver among them, to look up or purge", async () => {
    const { doc } = await aDeletedDoc();
    await deleteDoc(doc.id);
    for (const who of ["runner:abc", "driver:somehost", "mac:m1", "cell:c1", "probe", "joining"]) {
      expect((await lookUp(doc.id, who)).status).toBe(403);
      expect((await purge(doc.id, who)).status).toBe(403);
    }
    expect((await latestDocVersion(doc.id))?.kind).toBe("delete");
  });

  it("looks a deleted document up, purges it, and records the purge on Audit", async () => {
    const { product, doc } = await aDeletedDoc();
    expect(await (await lookUp(doc.id, "loopback")).json()).toMatchObject({ found: { state: "exists", title: doc.title } });
    const refused = await purge(doc.id, "loopback");
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/still exists: delete it first/);

    await deleteDoc(doc.id);
    expect(await (await lookUp(doc.id, "loopback")).json()).toMatchObject({ found: { state: "deleted", title: doc.title, owner: product.name, versions: 2 } });
    const res = await purge(doc.id, "loopback");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, title: doc.title, purged: 2 });
    expect(await (await lookUp(doc.id, "loopback")).json()).toMatchObject({ found: { state: "purged", title: doc.title } });
    expect((await purge(doc.id, "loopback")).status).toBe(409);
    expect((await listDecisions({ kind: "purge", productId: product.id })).map((d) => d.what)).toEqual([
      `Purged the 2 versions of the deleted document "${doc.title}" (${doc.id}), last owned by ${product.name}`,
    ]);
  });

  it("says when no document ever had the id", async () => {
    expect(await (await lookUp("no-such-doc", "loopback")).json()).toMatchObject({ found: { state: "none" } });
    expect((await purge("no-such-doc", "loopback")).status).toBe(409);
  });
});
