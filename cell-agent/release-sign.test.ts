import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent } from "./agent.mts";
import { signingPayload } from "../src/lib/release-signing.ts";

// The cell's side of a release's signatures (AFK-1874): what `release-sign` writes into its Zot, and what it refuses.
const ZOT = "zot.afk-cell-fixture.svc";
const D = (c: string) => `sha256:${c.repeat(64)}`;
const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const payload = (digest: string) => signingPayload(`${ZOT}/release/hub`, digest, "0".repeat(40));
const sig = (over: Partial<{ repository: string; digest: string; payload: string; signature: string }> = {}) => ({
  repository: `${ZOT}/release/hub`,
  digest: D("a"),
  payload: payload(D("a")).toString("base64"),
  signature: "MEUCIQDsig+/=",
  ...over,
});

/** An agent on the cell's Zot, with a stand-in registry that holds `held` blobs already and records every request. */
function cell(held: string[] = []) {
  const agent = Object.create(Agent.prototype) as Agent;
  (agent as unknown as { cfg: { zotHost: string } }).cfg = { zotHost: ZOT };
  agent.zotAuth = () => ({ authorization: "Basic YnVpbGRlcjp4" });
  const calls: { method: string; url: string; body: Buffer | null; headers: Record<string, string> }[] = [];
  const blobs = new Set(held);
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? Buffer.from(init.body as Uint8Array) : null;
    calls.push({ method, url: url.toString(), body, headers: (init.headers ?? {}) as Record<string, string> });
    const blob = /\/blobs\/(sha256:[0-9a-f]{64})$/.exec(url.pathname)?.[1];
    if (method === "HEAD" && blob) return new Response(null, { status: blobs.has(blob) ? 200 : 404 });
    if (method === "POST" && url.pathname.endsWith("/blobs/uploads/")) return new Response(null, { status: 202, headers: { location: `${url.pathname}u1?state=x` } });
    if (method === "PUT" && url.pathname.includes("/blobs/uploads/")) {
      const d = url.searchParams.get("digest")!;
      if (sha(body!) !== d) return new Response("digest mismatch", { status: 400 });
      blobs.add(d);
      return new Response(null, { status: 201 });
    }
    if (method === "PUT" && url.pathname.includes("/manifests/")) return new Response(null, { status: 201 });
    return new Response("unexpected", { status: 500 });
  });
  return { agent, calls, blobs };
}

afterEach(() => vi.unstubAllGlobals());

describe("a release's signatures attached in the cell (AFK-1874)", () => {
  it("pushes the payload and config, skipping a blob the Zot holds, and puts cosign's manifest at sha256-<hex>.sig", async () => {
    const p = payload(D("a"));
    const { agent, calls, blobs } = cell([sha(p)]);
    const r = await agent.releaseSign({ signatures: [sig()] });
    const put = calls.find((c) => c.method === "PUT" && c.url.includes("/manifests/"))!;
    expect(new URL(put.url).pathname).toBe(`/v2/release/hub/manifests/sha256-${"a".repeat(64)}.sig`);
    expect(put.headers["content-type"]).toBe("application/vnd.oci.image.manifest.v1+json");
    expect(put.headers.authorization).toBe("Basic YnVpbGRlcjp4");
    const m = JSON.parse(put.body!.toString());
    expect(m.layers).toEqual([{ mediaType: "application/vnd.dev.cosign.simplesigning.v1+json", size: p.length, digest: sha(p), annotations: { "dev.cosignproject.cosign/signature": "MEUCIQDsig+/=" } }]);
    expect(m.config.mediaType).toBe("application/vnd.oci.image.config.v1+json");
    expect(blobs.has(m.config.digest)).toBe(true);
    // The payload was held already: one upload, the config's.
    expect(calls.filter((c) => c.method === "POST").length).toBe(1);
    expect(r).toEqual({ signatures: { [`${ZOT}/release/hub@${D("a")}`]: sha(put.body!) } });
  });

  it.each([
    ["a repository outside release/", { repository: `${ZOT}/afk/hub` }, /not a release repository/],
    ["another registry's release/", { repository: `other.example/release/hub` }, /not a release repository/],
    ["a registry whose name is as long as the cell's", { repository: `${"x".repeat(ZOT.length)}/release/hub` }, /not a release repository/],
    ["a path that climbs out", { repository: `${ZOT}/release/hub/../../afk/hub` }, /not a release repository/],
    ["a digest that isn't sha256", { digest: "sha512:abc" }, /is not a digest/],
    ["a signature that isn't base64", { signature: "not base64!" }, /is not base64/],
    ["a payload naming another digest", { payload: payload(D("b")).toString("base64") }, /is not cosign's naming that digest/],
  ])("refuses %s, writing nothing", async (_, over, refused) => {
    const { agent, calls } = cell();
    await expect(agent.releaseSign({ signatures: [sig(over)] })).rejects.toThrow(refused);
    expect(calls).toEqual([]);
  });
});
