import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { termWords } from "./docs";
import { TEST_DB } from "./test-store";

/* AFK-10964: the tsvector keeps no position past 16,383 and at most 256 for
   a word, and its parser drops the words from a `<script>` to its close or
   the document's end and inside any `<…>`, so a phrase in any of these was
   invisible to `search @@ phraseto_tsquery`. */
describe("searchDocs past the tsvector's sight (AFK-10964)", () => {
  async function world() {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const doc = (title: string, content: string) => store.createDoc({ productId: product.id }, title, content, "");
    const ids = async (q: string) => (await store.searchDocs(q, { productId: product.id })).map((h) => h.id).sort();
    return { store, product, doc, ids };
  }

  it("finds a ref past the 16,383rd word, past a word's 256th mention, after an unclosed <script> and inside a <…>", async () => {
    const { doc, ids } = await world();
    const late = await doc("Late", `${"filler ".repeat(17_000)}then AFK-8127 closed it.`);
    const crowded = await doc("Crowded", `${"AFK-1 ".repeat(300)}and then AFK-8127 at last.`);
    const scripted = await doc("Scripted", "A `<script>` tag in prose, and AFK-8127 after it, with the path src/lib/store/docs.ts.");
    const tagged = await doc("Tagged", "The step reads <see AFK-8127 for why> and goes on.");
    const decoy = await doc("Decoy", `${"filler ".repeat(17_000)}AFK-812 and 8127x and AFK-81270`);
    expect(await ids("AFK-8127")).toEqual([late.id, crowded.id, scripted.id, tagged.id].sort());
    expect(await ids("src/lib/store/docs.ts")).toEqual([scripted.id]);
    expect(await ids("AFK-8127 closed")).toEqual([late.id]);
    expect(await ids("AFK-9999")).toEqual([]);
    expect(await ids("AFK-81270")).toEqual([decoy.id]);
  });

  it("snippets a hit the headline can't mark with about 16 words around its match", async () => {
    const { store, product, doc } = await world();
    const late = await doc(
      "Late",
      `${"filler ".repeat(17_000)}one two three four five six seven (AFK-8127) eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen.`,
    );
    const [hit] = await store.searchDocs("AFK-8127", { productId: product.id });
    expect(hit.id).toBe(late.id);
    expect(hit.snippet).toBe("two three four five six seven («AFK-8127») eight nine ten eleven twelve thirteen fourteen fifteen sixteen");
  });

  it("reads a role's own documents by its job, and the tree without any role's", async () => {
    const { store, product, doc } = await world();
    const tree = await doc("Tree", "the capacitor");
    const own = await store.createDoc({ productId: product.id, roleJob: "tech_lead" }, "Own", "the capacitor");
    const other = await store.createDoc({ productId: product.id, roleJob: "ops_manager" }, "Other", "the capacitor");
    const ids = async (roleJob?: "tech_lead" | null) =>
      (await store.searchDocs("capacitor", { productId: product.id, roleJob })).map((h) => h.id).sort();
    expect(await ids("tech_lead")).toEqual([own.id]);
    expect(await ids(null)).toEqual([tree.id]);
    expect(await ids()).toEqual([tree.id, own.id, other.id].sort());
  });
});

describe("termWords (AFK-10964)", () => {
  it("joins a term's ASCII runs, so no metacharacter reaches the regex", () => {
    expect(termWords("AFK-8127")).toBe("\\mAFK[^[:alnum:]]+8127\\M");
    expect(termWords("a.b*c(d)|e\\f[g]$^+?{1}")).toBe(
      "\\ma[^[:alnum:]]+b[^[:alnum:]]+c[^[:alnum:]]+d[^[:alnum:]]+e[^[:alnum:]]+f[^[:alnum:]]+g[^[:alnum:]]+1\\M",
    );
  });

  it("gives none for an empty term, punctuation alone or a non-ASCII letter", () => {
    expect(termWords("")).toBeNull();
    expect(termWords("—")).toBeNull();
    expect(termWords("…!")).toBeNull();
    expect(termWords("café")).toBeNull();
    expect(termWords("AFK-٣")).toBeNull();
  });
});
