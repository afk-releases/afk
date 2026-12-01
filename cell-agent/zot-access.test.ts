import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { render } from "../deploy/cell/chart/scripts/zot-access.mjs";
import { PRODUCT_SLUG, readerProducts, zotReader, zotReadersManifests } from "./templates.mts";

// What zot-access writes for Zot beside it (AFK-6259): the chart's base, a
// products/<slug>/** entry per product of each reader, and the hashes.
describe("zot-access", () => {
  const builder = { users: ["builder"], actions: ["read", "create", "update", "delete"] };
  const base = (products: Record<string, unknown>) =>
    JSON.stringify({ http: { auth: { htpasswd: { path: "/etc/zot/live/htpasswd" } }, accessControl: { repositories: { "products/**": products, "**": { policies: [builder] } } } } });
  const hash = (c: string) => `$2y$10$${c.repeat(53)}`;
  const readers = JSON.stringify([
    { user: "client-a", products: ["shop", "till"] },
    { user: "client-b", products: ["blog"] },
  ]);
  const htpasswd = `client-a:${hash("a")}\nclient-b:${hash("b")}\n`;

  it("gives each product an entry of its own, cloned from products/**, read by its client's reader alone", () => {
    const live = render(base({ policies: [builder] }), `builder:${hash("z")}`, readers, htpasswd);
    const repos = JSON.parse(live.config).http.accessControl.repositories;
    expect(repos["products/shop/**"]).toEqual({ policies: [builder, { users: ["client-a"], actions: ["read"] }] });
    expect(repos["products/till/**"]).toEqual({ policies: [builder, { users: ["client-a"], actions: ["read"] }] });
    expect(repos["products/blog/**"]).toEqual({ policies: [builder, { users: ["client-b"], actions: ["read"] }] });
    expect(repos["products/**"]).toEqual({ policies: [builder] });
    expect(live.htpasswd).toBe(`builder:${hash("z")}\nclient-a:${hash("a")}\nclient-b:${hash("b")}\n`);
  });

  it("keeps products/**'s anonymous and signed-in reads on each product's entry while the chart still grants them", () => {
    const open = { anonymousPolicy: ["read"], defaultPolicy: ["read"], policies: [builder] };
    const repos = JSON.parse(render(base(open), `builder:${hash("z")}`, readers, htpasswd).config).http.accessControl.repositories;
    expect(repos["products/blog/**"]).toEqual({ ...open, policies: [builder, { users: ["client-b"], actions: ["read"] }] });
  });

  it("passes over a reader with no hash, a name or slug that is not one, and readers it can't parse", () => {
    const odd = JSON.stringify([
      { user: "client-c", products: ["nohash"] },
      { user: "builder", products: ["shop"] },
      { user: "client-a", products: ["../x", "Shop", 3, "ok"] },
    ]);
    const live = render(base({ policies: [builder] }), `builder:${hash("z")}`, odd, `client-a:${hash("a")}\nbuilder:${hash("q")}\nclient-x:not-a-hash\n`);
    const repos = JSON.parse(live.config).http.accessControl.repositories;
    expect(Object.keys(repos).sort()).toEqual(["**", "products/**", "products/ok/**"]);
    expect(live.htpasswd).toBe(`builder:${hash("z")}\nclient-a:${hash("a")}\n`);
    const none = render(base({ policies: [builder] }), `builder:${hash("z")}`, "{not json", null);
    expect(Object.keys(JSON.parse(none.config).http.accessControl.repositories)).toEqual(["products/**", "**"]);
    expect(none.htpasswd).toBe(`builder:${hash("z")}\n`);
  });

  // The script keeps its own copies of the slug and reader-name patterns, so
  // a reader or product the agent makes and the script passes over would be
  // unpullable once anonymous reads are off (AFK-6327).
  it("takes every reader and product the agent writes, at the edges of their names", () => {
    const clients = [
      { slug: "Shop Co", products: ["shop", "0till", "p".repeat(63)] },
      { slug: `${"a".repeat(39)}-${"b".repeat(20)}`, products: ["9"] },
      { slug: `${"c".repeat(45)}`, products: ["a-b-c"] },
      { slug: "---", products: ["blog"] },
      { slug: "9 Lives 2", products: ["cat9"] },
      { slug: "Web3 Shop 7", products: ["w3b"] },
    ];
    const readers = clients.map((c, i) => ({ user: zotReader(c), password: `pw${i}`, hash: hash(String.fromCharCode(100 + i)), products: readerProducts(c) }));
    const [, secret] = zotReadersManifests({ cell: "fixture", namespace: "afk-cell-fixture" }, readers);
    const data = (key: string) => Buffer.from(secret.body.data[key], "base64").toString("utf8");
    const live = render(base({ policies: [builder] }), `builder:${hash("z")}`, data("readers.json"), data("htpasswd"));
    const repos = JSON.parse(live.config).http.accessControl.repositories;
    for (const r of readers) {
      expect(r.products.length).toBeGreaterThan(0);
      for (const slug of r.products) expect(repos[`products/${slug}/**`]).toEqual({ policies: [builder, { users: [r.user], actions: ["read"] }] });
    }
    expect(Object.keys(repos)).toHaveLength(readers.flatMap((r) => r.products).length + 2);
    expect(live.htpasswd.trim().split("\n").map((l: string) => l.split(":")[0]).sort()).toEqual(["builder", ...readers.map((r) => r.user)].sort());
    const script = readFileSync(path.join(__dirname, "../deploy/cell/chart/scripts/zot-access.mjs"), "utf8");
    expect(script).toContain(`const SLUG = /${PRODUCT_SLUG}/;`);
  });
});
