import { describe, expect, it } from "vitest";
import { upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { createProduct } from "@/lib/store/bound/products";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);

/**
 * The parameter the gate checks is the one the route reads (AFK-1156): a
 * one-product Viewer passes the gate with `?product=<mine>`, so the route
 * must read that, never a `productId=` the gate never looked at.
 */
describe("GET /api/alert-sources", () => {
  it("lists the product its ?product= names, whatever else the query says", async () => {
    const mine = await createProduct(`Alerts ${tag()}`);
    const theirs = await createProduct(`Alerts ${tag()}`);
    await upsertAlertSource({ productId: mine.id, kind: "grafana", label: "mine" });
    await upsertAlertSource({ productId: theirs.id, kind: "grafana", label: "theirs" });
    const res = await GET(new Request(`http://x/api/alert-sources?product=${mine.id}&productId=${theirs.id}`));
    const { sources } = (await res.json()) as { sources: { label: string }[] };
    expect(sources.map((s) => s.label)).toEqual(["mine"]);
  });
});
