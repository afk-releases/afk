// What a build or test VM may reach (AFK-2502), as the hub hands its job to a Mac.

import { describe, expect, it } from "vitest";
import { createClient, updateClient } from "../store/bound/clients";
import { putEgressEntry } from "../store/bound/egress";
import { createProduct } from "../store/bound/products";
import { BASE_LIST } from "../gateway/base-list";
import { hubHostsOf, VM_APPLE, VM_EXTRA, vmEgressFor } from "./vm-egress";

const n = () => Math.random().toString(36).slice(2, 8);
const repo = (slug: string) => ({ repo: { slug, name: "app", remotePath: `/git/${slug}/app.git` } });

describe("a VM's egress list", () => {
  it("holds Apple's, the base list's hosts, and the product's own and its siblings', with their ports", async () => {
    const client = await createClient(`Client ${n()}`);
    const product = await createProduct(`vm-egress-${n()}`, { clientId: client.id });
    const sibling = await createProduct(`vm-egress-${n()}`, { clientId: client.id });
    const stranger = await createProduct(`vm-egress-${n()}`);
    await putEgressEntry(product.id, "api.stripe.com", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "STRIPE_KEY" }] }, "", "x");
    await putEgressEntry(product.id, "db.example.net", 5432, { mode: "tunnel" }, "", "x");
    await putEgressEntry(sibling.id, "maps.example.net", 443, { mode: "tunnel" }, "", "x");
    await putEgressEntry(stranger.id, "stranger.example.net", 443, { mode: "tunnel" }, "", "x");
    const open = await vmEgressFor(repo(product.slug));
    for (const h of [...VM_APPLE, ...VM_EXTRA, "registry.npmjs.org", "github.com", "*.githubusercontent.com", "api.stripe.com", "db.example.net:5432", "maps.example.net"]) expect(open.allow).toContain(h);
    expect(open.allow).toHaveLength(new Set(open.allow).size);
    expect(open.allow.length).toBe(VM_APPLE.length + VM_EXTRA.length + new Set(BASE_LIST.map((e) => (e.port && e.port !== 443 ? `${e.host}:${e.port}` : e.host))).size + 3);
    expect(open.allow).toContain("deb.debian.org:80");
    expect(open.allow).not.toContain("stranger.example.net");
    // A client that keeps its products apart gives a VM none of its siblings' hosts.
    await updateClient(client.id, { productsApart: true });
    expect((await vmEgressFor(repo(product.slug))).allow).not.toContain("maps.example.net");
  });

  it("holds only afk's own hosts for a repo of no product here", async () => {
    const list = await vmEgressFor(repo(`nobody-${n()}`));
    expect(list.allow).toContain("*.apple.com");
    expect(list.allow).not.toContain("api.stripe.com");
  });

  it("names the hub's own hostnames for a VM to refuse", () => {
    expect(hubHostsOf(["https://machines.board.example.com", "https://join.board.example.com/", null, "http://127.0.0.1:2350", "not a url"])).toEqual([
      "machines.board.example.com",
      "join.board.example.com",
    ]);
  });
});
