import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "./agent.mts";

// The cell's side of dropping a superseded release (AFK-7309): what `release-drop` deletes in its Zot, and what it keeps.
const ZOT = "zot.afk-cell-fixture.svc";
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const blob = (name: string) => ({ digest: sha(name), size: name.length * 1000 });
const image = (...layers: string[]) => Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: blob(`cfg-${layers.join()}`), layers: layers.map(blob) }));
const index = (...images: Buffer[]) => Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: images.map((m) => ({ digest: sha(m) })) }));

/** A stand-in Zot holding `manifests` by digest and `tags` naming them, in release/runner, recording every request; a blob in `named` answers 405, as one another manifest still names. */
function cell(manifests: Buffer[], tags: Record<string, Buffer>, named: string[] = []) {
  const agent = Object.create(Agent.prototype) as Agent;
  (agent as unknown as { cfg: { zotHost: string } }).cfg = { zotHost: ZOT };
  agent.zotAuth = () => ({ authorization: "Basic YnVpbGRlcjp4" });
  const byDigest = new Map(manifests.map((m) => [sha(m), m]));
  const calls: { method: string; path: string }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname });
    if (url.pathname === "/v2/release/runner/tags/list") return Response.json({ name: "release/runner", tags: Object.keys(tags) });
    const ref = /\/manifests\/(.+)$/.exec(url.pathname)?.[1];
    if (ref && method === "GET") {
      const body = tags[ref] ?? byDigest.get(ref);
      return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response("no", { status: 404 });
    }
    if (ref && method === "DELETE") return byDigest.delete(ref) ? new Response(null, { status: 202 }) : new Response("no", { status: 404 });
    const b = /\/blobs\/(.+)$/.exec(url.pathname)?.[1];
    if (b && method === "DELETE") return named.includes(b) ? new Response("referenced", { status: 405 }) : new Response(null, { status: 202 });
    return new Response("unexpected", { status: 500 });
  });
  return { agent, calls, deleted: () => calls.filter((c) => c.method === "DELETE").map((c) => c.path) };
}

afterEach(() => vi.unstubAllGlobals());

const runner = `${ZOT}/release/runner`;

describe("a superseded release dropped from the cell's Zot (AFK-7309)", () => {
  it("deletes the index, then the images it names, then each blob they name, counting the bytes", async () => {
    const amd = image("a1", "a2");
    const arm = image("b1");
    const old = index(amd, arm);
    const { agent, deleted } = cell([old, amd, arm], { "0123456789ab": old });
    const r = await agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha(old), tag: "0123456789ab" }], keep: [] });
    expect(deleted()).toEqual([
      `/v2/release/runner/manifests/${sha(old)}`,
      `/v2/release/runner/manifests/${sha(amd)}`,
      `/v2/release/runner/manifests/${sha(arm)}`,
      ...[`cfg-a1,a2`, "a1", "a2", "cfg-b1", "b1"].map((n) => `/v2/release/runner/blobs/${sha(n)}`),
    ]);
    expect(r).toEqual({ manifests: 3, blobs: 5, bytes: ["cfg-a1,a2", "a1", "a2", "cfg-b1", "b1"].join("").length * 1000, kept: 0 });
  });

  it("keeps a digest any other tag names now, a keep tag or a newer build's, since a delete by digest takes every tag on it", async () => {
    const same = image("unchanged");
    const old = index(same);
    // The next build's runner is the same image, so its index has the same digest under its own tag.
    for (const tag of ["_built-ba9876543210", "_prepared", "_integration", "ba9876543210"]) {
      const { agent, deleted } = cell([old, same], { "0123456789ab": old, [tag]: old });
      const r = await agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha(old), tag: "0123456789ab" }], keep: [] });
      expect(deleted(), tag).toEqual([]);
      expect(r.kept).toBe(1);
    }
  });

  it("keeps an image a kept index still names, dropping the rest of the old index", async () => {
    const shared = image("s1");
    const gone = image("g1");
    const old = index(shared, gone);
    const kept = index(shared, image("n1"));
    const { agent, deleted } = cell([old, shared, gone, kept], { "0123456789ab": old, "_built-ba9876543210": kept });
    await agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha(old), tag: "0123456789ab" }], keep: [] });
    expect(deleted()).toEqual([`/v2/release/runner/manifests/${sha(old)}`, `/v2/release/runner/manifests/${sha(gone)}`, ...["cfg-g1", "g1"].map((n) => `/v2/release/runner/blobs/${sha(n)}`)]);
  });

  it("counts a dropped build's own `_built-` tag as its own, which Zot's retention prunes only at its hourly GC", async () => {
    const old = index(image("o1"));
    const { agent, deleted } = cell([old], { "0123456789ab": old, "_built-0123456789ab": old, "_built-0123456789ab.sig": old });
    await agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha(old), tag: "0123456789ab" }], keep: [] });
    expect(deleted()[0]).toBe(`/v2/release/runner/manifests/${sha(old)}`);
  });

  it("keeps what the hub names, though no tag does: a full copy's build or a release a copy runs", async () => {
    const old = index(image("c1"));
    const { agent, deleted } = cell([old], {});
    const r = await agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha(old), tag: "0123456789ab" }], keep: [{ repository: runner, digest: sha(old) }] });
    expect(deleted()).toEqual([]);
    expect(r.kept).toBe(1);
  });

  it("drops a failed build by its own tag, and leaves a blob Zot says another manifest still names", async () => {
    const img = image("f1", "shared");
    const { agent, deleted } = cell([img], { "0123456789ab": img }, [sha("shared")]);
    const r = await agent.releaseDrop({ artefacts: [{ repository: runner, tag: "0123456789ab" }], keep: [] });
    expect(deleted()).toEqual([`/v2/release/runner/manifests/${sha(img)}`, ...["cfg-f1,shared", "f1", "shared"].map((n) => `/v2/release/runner/blobs/${sha(n)}`)]);
    expect(r).toMatchObject({ manifests: 1, blobs: 2 });
  });

  it("answers for one already gone without deleting anything", async () => {
    const { agent, deleted } = cell([], {});
    expect(await agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha("gone") }], keep: [] })).toEqual({ manifests: 0, blobs: 0, bytes: 0, kept: 0 });
    expect(deleted()).toEqual([]);
  });

  it("reads the tags only once a keep asked before it has moved them", async () => {
    const old = index(image("k1"));
    const { agent, calls, deleted } = cell([old], { "0123456789ab": old });
    let release!: () => void;
    const held = agent.inZotTurn(() => new Promise<void>((r) => (release = r)));
    const dropping = agent.releaseDrop({ artefacts: [{ repository: runner, digest: sha(old), tag: "0123456789ab" }], keep: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([]);
    release();
    await held;
    await dropping;
    expect(deleted()[0]).toBe(`/v2/release/runner/manifests/${sha(old)}`);
  });

  it.each([
    ["a repository outside release/", { artefacts: [{ repository: `${ZOT}/products/x/env-hub`, digest: sha("x") }] }, /not a release repository/],
    ["a keep outside release/", { keep: [{ repository: `${ZOT}/afk/hub`, digest: sha("x") }] }, /not a release repository/],
    ["a path that climbs out", { artefacts: [{ repository: `${ZOT}/release/../products/x/keep`, digest: sha("x") }] }, /not a release repository/],
    ["a digest that isn't sha256", { artefacts: [{ repository: runner, digest: "sha512:abc" }] }, /is not a digest/],
    ["a tag that isn't a release build's own", { artefacts: [{ repository: runner, tag: "_prepared" }] }, /not a release build's own tag/],
    ["an artefact naming nothing", { artefacts: [{ repository: runner }] }, /neither a digest nor a tag/],
  ])("refuses %s, asking the Zot nothing", async (_, over, refused) => {
    const { agent, calls } = cell([], {});
    await expect(agent.releaseDrop({ artefacts: [], keep: [], ...over } as never)).rejects.toThrow(refused);
    expect(calls).toEqual([]);
  });
});
