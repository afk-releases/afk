import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "./agent.mts";
import { heldDigestTag } from "../src/lib/cells/release.ts";
import type { EnvHoldArgs } from "../src/lib/cells/types.ts";

// The cell's side of holding a product's environments' images (AFK-10882): what `env-hold` tags and takes off in its
// Zot, and what it refuses. The tag is the hub's own `heldDigestTag`, so a change to either side fails here.
const ZOT = "zot.afk-cell-fixture.svc";
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const image = (n: number) => Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", layers: [], n }));
const [A, B, C] = [image(1), image(2), image(3)];
const ref = (repo: string, b: Buffer, host = ZOT) => ({ ref: `${host}/${repo}@${sha(b)}`, tag: heldDigestTag(sha(b)) });

/**
 * An agent serving client `c1` on a stand-in Zot: `repos` each repository's tags, by tag to digest, and its manifests by
 * digest; the catalog paged two at a time, as Zot's `Link` header pages it. `failPut` answers a PUT there with a 500.
 */
function cell(repos: Record<string, { tags: Record<string, string>; manifests: Buffer[] }>, opts: { failPut?: string } = {}) {
  const agent = Object.create(Agent.prototype) as Agent;
  (agent as unknown as { cfg: { zotHost: string } }).cfg = { zotHost: ZOT };
  (agent as unknown as { served: Map<string, unknown> }).served = new Map([["c1", { id: "c1" }]]);
  agent.zotAuth = () => ({ authorization: "Basic YnVpbGRlcjp4" });
  const calls: { method: string; path: string }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname });
    if (url.pathname === "/v2/_catalog") return catalogPage(Object.keys(repos).sort(), url.searchParams.get("last"));
    const [, name, kind, ref] = /^\/v2\/(.+)\/(manifests|tags)\/(.+)$/.exec(url.pathname)!;
    const repo = repos[name];
    if (kind === "tags") return repo ? new Response(JSON.stringify({ tags: Object.keys(repo.tags) }), { status: 200 }) : new Response("no", { status: 404 });
    if (method === "PUT" && opts.failPut === name) return new Response("full", { status: 500 });
    return manifestAnswer(repo, method, ref, init.body as Uint8Array | undefined);
  });
  return { agent, calls };
}

/** A page of the stand-in's catalog, two repositories to a page, with Zot's `Link` header where another follows. */
function catalogPage(names: string[], last: string | null): Response {
  const from = last ? names.indexOf(last) + 1 : 0;
  const page = names.slice(from, from + 2);
  const headers: Record<string, string> = from + 2 < names.length ? { link: `</v2/_catalog?last=${page.at(-1)}&n=2>; rel="next"` } : {};
  return new Response(JSON.stringify({ repositories: page }), { status: 200, headers });
}

/** The stand-in's answer to a manifest's GET by digest, PUT at a tag, or DELETE by tag. */
function manifestAnswer(repo: { tags: Record<string, string>; manifests: Buffer[] } | undefined, method: string, ref: string, body: Uint8Array | undefined): Response {
  if (method === "GET") {
    const found = repo?.manifests.find((b) => sha(b) === ref);
    return found ? new Response(new Uint8Array(found), { status: 200, headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } }) : new Response("no", { status: 404 });
  }
  if (method === "PUT") {
    repo!.tags[ref] = sha(Buffer.from(body!));
    return new Response(null, { status: 201 });
  }
  if (!repo || !(ref in repo.tags)) return new Response("no", { status: 404 });
  delete repo.tags[ref];
  return new Response(null, { status: 202 });
}

afterEach(() => vi.unstubAllGlobals());

describe("an environment's images held in the cell's Zot (AFK-10882)", () => {
  it("tags each image an environment runs by its digest's own tag, read by digest, and takes off every _held- tag no environment holds", async () => {
    const hub = "products/fixture/env-hub";
    const runner = "products/fixture/env-runner";
    const repos = {
      [hub]: { tags: { ["a".repeat(40)]: sha(A), [heldDigestTag(sha(B))]: sha(B), ["b".repeat(40)]: sha(B) }, manifests: [A, B] },
      [runner]: { tags: { [heldDigestTag(sha(C))]: sha(C) }, manifests: [C] },
      // Another product's, a check's and a mirror's repositories: none is touched.
      "products/fixture/check-app": { tags: { [heldDigestTag(sha(C))]: sha(C) }, manifests: [C] },
      "products/other/env-hub": { tags: { [heldDigestTag(sha(B))]: sha(B) }, manifests: [B] },
      "mirror/docker.io/library/postgres": { tags: { [heldDigestTag(sha(C))]: sha(C) }, manifests: [C] },
    };
    const { agent, calls } = cell(repos);
    const r = await agent.envHold({ clientId: "c1", product: "fixture", images: [ref(hub, A)] });
    expect(r).toEqual({ kept: 1, gone: [], elsewhere: [], failed: [], untagged: 2 });
    expect(repos[hub].tags).toEqual({ ["a".repeat(40)]: sha(A), ["b".repeat(40)]: sha(B), [heldDigestTag(sha(A))]: sha(A) });
    expect(repos[runner].tags).toEqual({});
    const untouched = (["products/fixture/check-app", "products/other/env-hub", "mirror/docker.io/library/postgres"] as const).map((r) => Object.keys(repos[r].tags));
    expect(untouched).toEqual([[heldDigestTag(sha(C))], [heldDigestTag(sha(B))], [heldDigestTag(sha(C))]]);
    // Read by digest, never by a tag a later build could have moved; the catalog followed past its first page.
    const reads = { manifests: calls.filter((c) => c.method === "GET" && c.path.includes("/manifests/")).map((c) => c.path), catalogPages: calls.filter((c) => c.path === "/v2/_catalog").length };
    expect(reads).toEqual({ manifests: [`/v2/${hub}/manifests/${sha(A)}`], catalogPages: 3 });
  });

  it("keeps a tag by its repository: the same digest held in one repository loses its tag in another none holds", async () => {
    const hub = "products/fixture/env-hub";
    const web = "products/fixture/env-web";
    const repos = {
      [hub]: { tags: { [heldDigestTag(sha(A))]: sha(A) }, manifests: [A] },
      [web]: { tags: { [heldDigestTag(sha(A))]: sha(A) }, manifests: [A] },
    };
    const { agent } = cell(repos);
    const r = await agent.envHold({ clientId: "c1", product: "fixture", images: [ref(hub, A)] });
    expect(r.untagged).toBe(1);
    expect(Object.keys(repos[hub].tags)).toEqual([heldDigestTag(sha(A))]);
    expect(repos[web].tags).toEqual({});
  });

  it("answers an image gone, one on another cell's host and one it couldn't tag, never throwing, and takes no asked hold off", async () => {
    const hub = "products/fixture/env-hub";
    const runner = "products/fixture/env-runner";
    const repos = {
      [hub]: { tags: {}, manifests: [A] },
      [runner]: { tags: { [heldDigestTag(sha(C))]: sha(C) }, manifests: [C] },
    };
    const { agent } = cell(repos, { failPut: runner });
    const r = await agent.envHold({ clientId: "c1", product: "fixture", images: [ref(hub, A), ref(hub, B), ref(hub, B, "zot.afk-cell-other.svc"), ref(runner, C)] });
    // The runner's hold was asked: its write failed, and the tag already there stays.
    expect(r).toEqual({ kept: 1, gone: [ref(hub, B).ref], elsewhere: [ref(hub, B, "zot.afk-cell-other.svc").ref], failed: [`${ref(runner, C).ref}: tagging it answered 500: full`], untagged: 0 });
    expect(Object.keys(repos[runner].tags)).toEqual([heldDigestTag(sha(C))]);
  });

  it("refuses a client the cell doesn't serve, another product's image, a repository that isn't an environment's, and a tag that isn't the digest's", async () => {
    const { agent, calls } = cell({});
    const env = "products/fixture/env-hub";
    const refused: [EnvHoldArgs, string][] = [
      [{ clientId: "c2", product: "fixture", images: [] }, "this cell does not serve that client"],
      [{ clientId: "c1", product: "fixture", images: [ref("products/other/env-hub", A)] }, "is not an image of fixture's environments by digest"],
      [{ clientId: "c1", product: "fixture", images: [ref("products/fixture/check-app", A)] }, "is not an image of fixture's environments by digest"],
      [{ clientId: "c1", product: "fixture", images: [ref("release/hub", A)] }, "is not an image of fixture's environments by digest"],
      [{ clientId: "c1", product: "fixture", images: [{ ref: `${ZOT}/${env}:${"a".repeat(40)}`, tag: heldDigestTag(sha(A)) }] }, "by digest"],
      [{ clientId: "c1", product: "fixture", images: [{ ...ref(env, A), tag: heldDigestTag(sha(B)) }] }, "is not the tag"],
      [{ clientId: "c1", product: "../x", images: [] }, "is not a product's slug"],
    ];
    for (const [args, why] of refused) await expect(agent.envHold(args), why).rejects.toThrow(why);
    expect(calls).toEqual([]);
  });

  it("takes nothing off where Zot's catalog pages without end, and says so", async () => {
    const hub = "products/fixture/env-hub";
    const repos = { [hub]: { tags: { [heldDigestTag(sha(B))]: sha(B) }, manifests: [A, B] } };
    const { agent } = cell(repos);
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/v2/_catalog" ? new Response(JSON.stringify({ repositories: [hub] }), { status: 200, headers: { link: '</v2/_catalog?last=x&n=1000>; rel="next"' } }) : fetched(input, init),
    );
    await expect(agent.envHold({ clientId: "c1", product: "fixture", images: [ref(hub, A)] })).rejects.toThrow("the cell's Zot's catalog ran past 1000 pages of 1000 repositories");
    expect(Object.keys(repos[hub].tags).sort()).toEqual([heldDigestTag(sha(A)), heldDigestTag(sha(B))].sort());
  });

  it("applies one product's holds after another's, in the order asked", async () => {
    const hub = "products/fixture/env-hub";
    const repos = { [hub]: { tags: {}, manifests: [A, B] } };
    const { agent } = cell(repos);
    await Promise.all([agent.envHold({ clientId: "c1", product: "fixture", images: [ref(hub, A)] }), agent.envHold({ clientId: "c1", product: "fixture", images: [ref(hub, B)] })]);
    expect(Object.keys(repos[hub].tags)).toEqual([heldDigestTag(sha(B))]);
  });
});
