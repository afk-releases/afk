import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "./agent.mts";
import { builtTag, heldDigestTag, heldTag, PINNED_TAG, PREPARED_TAG } from "../src/lib/cells/release.ts";

// The cell's side of keeping a release (AFK-4096): what `release-keep` tags in its Zot, and what it refuses.
// The tags are the hub's own, from src/lib/cells/release.ts, so a change to either side fails here (AFK-4181).
const ZOT = "zot.afk-cell-fixture.svc";
// The tag the release afk's integration ran was kept by (AFK-5202): the cell still takes it, though no hub moves it since AFK-10549.
const INTEGRATION_TAG = "_integration";
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const INDEX = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [] }));
const SIG = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers: [] }));
const TYPES: Record<string, string> = { [sha(INDEX)]: "application/vnd.oci.image.index.v1+json", [sha(SIG)]: "application/vnd.oci.image.manifest.v1+json" };

/** An agent on the cell's Zot, with a stand-in registry holding INDEX and SIG by digest (or `lying`'s bytes for any digest), recording every request. */
function cell(lying: Buffer | null = null) {
  const agent = Object.create(Agent.prototype) as Agent;
  (agent as unknown as { cfg: { zotHost: string } }).cfg = { zotHost: ZOT };
  agent.zotAuth = () => ({ authorization: "Basic YnVpbGRlcjp4" });
  const calls: { method: string; path: string; body: Buffer | null; headers: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname, body: init.body ? Buffer.from(init.body as Uint8Array) : null, headers: (init.headers ?? {}) as Record<string, string> });
    const ref = /\/manifests\/(.+)$/.exec(url.pathname)?.[1] ?? "";
    if (method === "GET") {
      const body = lying ?? (ref === sha(INDEX) ? INDEX : ref === sha(SIG) ? SIG : null);
      return body ? new Response(new Uint8Array(body), { status: 200, headers: { "content-type": TYPES[ref] ?? "application/octet-stream" } }) : new Response("no", { status: 404 });
    }
    if (method === "PUT") return new Response(null, { status: 201 });
    return new Response("unexpected", { status: 500 });
  });
  return { agent, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe("a release kept in the cell's Zot (AFK-4096)", () => {
  it("puts each artefact's manifest again at the tag, and its signature's at <tag>.sig, as the bytes and type it read", async () => {
    const { agent, calls } = cell();
    const tag = builtTag("0123456789ab".padEnd(40, "c"));
    const r = await agent.releaseKeep({
      tag,
      artefacts: [
        { repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: sha(SIG) },
        { repository: `${ZOT}/release/charts/afk-cell`, digest: sha(SIG), signature: null },
      ],
    });
    expect(r).toEqual({ kept: 3 });
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.path)).toEqual([`/v2/release/hub/manifests/${tag}`, `/v2/release/hub/manifests/${tag}.sig`, `/v2/release/charts/afk-cell/manifests/${tag}`]);
    expect(sha(puts[0].body!)).toBe(sha(INDEX));
    expect(puts[0].headers["content-type"]).toBe("application/vnd.oci.image.index.v1+json");
    expect(puts[1].headers["content-type"]).toBe("application/vnd.oci.image.manifest.v1+json");
    expect(puts.every((c) => c.headers.authorization === "Basic YnVpbGRlcjp4")).toBe(true);
    // Read by digest, never by a tag a later build could have moved.
    expect(calls.filter((c) => c.method === "GET").map((c) => c.path)).toEqual([`/v2/release/hub/manifests/${sha(INDEX)}`, `/v2/release/hub/manifests/${sha(SIG)}`, `/v2/release/charts/afk-cell/manifests/${sha(SIG)}`]);
  });

  it("moves _prepared", async () => {
    const { agent, calls } = cell();
    await agent.releaseKeep({ tag: PREPARED_TAG, artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: sha(SIG) }] });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([`/v2/release/hub/manifests/${PREPARED_TAG}`, `/v2/release/hub/manifests/${PREPARED_TAG}.sig`]);
  });

  it("moves _integration onto what afk's integration runs (AFK-5202)", async () => {
    const { agent, calls } = cell();
    await agent.releaseKeep({ tag: INTEGRATION_TAG, artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: sha(SIG) }] });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([`/v2/release/hub/manifests/${INTEGRATION_TAG}`, `/v2/release/hub/manifests/${INTEGRATION_TAG}.sig`]);
  });

  it("moves _pinned onto the release a rehearsal hub's release.json names (AFK-7102)", async () => {
    const { agent, calls } = cell();
    await agent.releaseKeep({ tag: PINNED_TAG, artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: sha(SIG) }] });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([`/v2/release/hub/manifests/${PINNED_TAG}`, `/v2/release/hub/manifests/${PINNED_TAG}.sig`]);
  });

  it("puts _held- on a release something holds, by its commit or a held digest's own (AFK-10747)", async () => {
    for (const tag of [heldTag("0123456789ab".padEnd(40, "c")), heldDigestTag(sha(INDEX))]) {
      const { agent, calls } = cell();
      await agent.releaseKeep({ tag, artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: sha(SIG) }] });
      expect(calls.filter((c) => c.method === "PUT").map((c) => c.path), tag).toEqual([`/v2/release/hub/manifests/${tag}`, `/v2/release/hub/manifests/${tag}.sig`]);
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["a tag retention doesn't count apart", { tag: "0123456789ab" }, /not a tag a release is kept by/],
    ["a held tag that isn't twelve hex", { tag: "_held-latest" }, /not a tag a release is kept by/],
    ["a held tag too short", { tag: "_held-0123456789a" }, /not a tag a release is kept by/],
    ["a built tag that isn't a short sha", { tag: "_built-latest" }, /not a tag a release is kept by/],
    ["a keep tag led by one it knows", { tag: "_integration-old" }, /not a tag a release is kept by/],
    ["a pinned tag naming a target", { tag: "_pinned-rehearsal-hub" }, /not a tag a release is kept by/],
    ["a repository outside release/", { artefacts: [{ repository: `${ZOT}/afk/hub`, digest: sha(INDEX) }] }, /not a release repository/],
    ["a path that climbs out", { artefacts: [{ repository: `${ZOT}/release/hub/../../afk/hub`, digest: sha(INDEX) }] }, /not a release repository/],
    ["a digest that isn't sha256", { artefacts: [{ repository: `${ZOT}/release/hub`, digest: "sha512:abc" }] }, /is not a digest/],
    ["a signature that isn't a digest", { artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: "latest" }] }, /is not a digest/],
  ])("refuses %s, asking the Zot nothing", async (_, over, refused) => {
    const { agent, calls } = cell();
    await expect(agent.releaseKeep({ tag: PREPARED_TAG, artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX) }], ...over } as never)).rejects.toThrow(refused);
    expect(calls).toEqual([]);
  });

  it("takes the tag the hub's builtTag makes of any commit", async () => {
    for (const commit of ["0".repeat(40), "f".repeat(40), createHash("sha1").update("a commit").digest("hex"), "0123456789abcdef0123456789abcdef01234567"]) {
      const { agent, calls } = cell();
      await agent.releaseKeep({ tag: builtTag(commit), artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX), signature: null }] });
      expect(calls.filter((c) => c.method === "PUT").map((c) => c.path), commit).toEqual([`/v2/release/hub/manifests/${builtTag(commit)}`]);
      vi.unstubAllGlobals();
    }
  });

  it("tags nothing whose bytes aren't the digest asked for", async () => {
    const { agent, calls } = cell(Buffer.from("other"));
    await expect(agent.releaseKeep({ tag: PREPARED_TAG, artefacts: [{ repository: `${ZOT}/release/hub`, digest: sha(INDEX) }] })).rejects.toThrow(/answered other bytes/);
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
  });
});

/** An agent on a stand-in Zot holding `tags` by repository, which deletes a tag alone as v2.1.22 does, recording every request. */
function tagged(tags: Record<string, string[]>) {
  const agent = Object.create(Agent.prototype) as Agent;
  (agent as unknown as { cfg: { zotHost: string } }).cfg = { zotHost: ZOT };
  agent.zotAuth = () => ({ authorization: "Basic YnVpbGRlcjp4" });
  const held = new Map(Object.entries(tags).map(([r, t]) => [r, new Set(t)]));
  const calls: { method: string; path: string }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname });
    const list = /^\/v2\/(.+)\/tags\/list$/.exec(url.pathname);
    if (method === "GET" && list) return held.has(list[1]) ? Response.json({ name: list[1], tags: [...held.get(list[1])!] }) : new Response("no", { status: 404 });
    const del = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(url.pathname);
    if (method === "DELETE" && del) return held.get(del[1])?.delete(del[2]) ? new Response(null, { status: 202 }) : new Response("no", { status: 404 });
    return new Response("unexpected", { status: 500 });
  });
  return { agent, calls, held };
}

describe("a release no longer held, its `_held-` tags taken off (AFK-10747)", () => {
  const a = heldTag("a".repeat(40));
  const b = heldTag("b".repeat(40));
  const c = heldDigestTag(`sha256:${"c".repeat(64)}`);

  it("deletes by tag each `_held-` tag and its signature's that keep doesn't name, and no other tag, once however often it is asked", async () => {
    const { agent, calls, held } = tagged({
      "release/hub": [a, `${a}.sig`, b, `${b}.sig`, builtTag("a".repeat(40)), PINNED_TAG, "0123456789ab", "_held-latest"],
      "release/charts/afk-cell": [a, b, c, "0.2.180"],
    });
    const args = { keep: [b], repositories: [`${ZOT}/release/hub`, `${ZOT}/release/charts/afk-cell`, `${ZOT}/release/default`] };
    expect(await agent.releaseUnhold(args)).toEqual({ untagged: 4 });
    expect(calls.filter((x) => x.method === "DELETE").map((x) => x.path)).toEqual([
      `/v2/release/hub/manifests/${a}`,
      `/v2/release/hub/manifests/${a}.sig`,
      `/v2/release/charts/afk-cell/manifests/${a}`,
      `/v2/release/charts/afk-cell/manifests/${c}`,
    ]);
    expect([...held.get("release/hub")!]).toEqual([b, `${b}.sig`, builtTag("a".repeat(40)), PINNED_TAG, "0123456789ab", "_held-latest"]);
    // Asked again with the same keep, it deletes nothing more.
    calls.length = 0;
    expect(await agent.releaseUnhold(args)).toEqual({ untagged: 0 });
    expect(calls.filter((x) => x.method === "DELETE")).toEqual([]);
  });

  it.each([
    ["a repository outside release/", { repositories: [`${ZOT}/afk/hub`] }, /not a release repository/],
    ["a path that climbs out", { repositories: [`${ZOT}/release/hub/../../afk/hub`] }, /not a release repository/],
    ["a keep that isn't a held tag", { keep: [PINNED_TAG] }, /not a tag a held release is kept by/],
    ["a keep of a short too long", { keep: [`${a}0`] }, /not a tag a held release is kept by/],
  ])("refuses %s, asking the Zot nothing", async (_, over, refused) => {
    const { agent, calls } = tagged({ "release/hub": [a] });
    await expect(agent.releaseUnhold({ keep: [], repositories: [`${ZOT}/release/hub`], ...over })).rejects.toThrow(refused);
    expect(calls).toEqual([]);
  });

  it("runs in its turn with release-keep, so a keep asked first is read", async () => {
    const { agent } = tagged({ "release/hub": [a] });
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const keep = agent.inZotTurn(async () => {
      await gate;
      order.push("keep");
    });
    const unhold = agent.releaseUnhold({ keep: [], repositories: [`${ZOT}/release/hub`] }).then(() => void order.push("unhold"));
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([]);
    open();
    await Promise.all([keep, unhold]);
    expect(order).toEqual(["keep", "unhold"]);
  });
});
