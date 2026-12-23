import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Taking the record of changes (AFK-3776): only a person who is an Admin of
 * the product, never a machine's token; Audit's page offers it only where it
 * would be let through. A month's record is built behind the ask (AFK-5444):
 * the ask answers at once, the build's step is read back, and each download
 * of a ready build is recorded as an Exports decision before anything is
 * sent, so a build nobody takes reads as no export.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-audit-changes-"));
});

/** Where set, every build of the record waits on this forever: the door's cut is 15 s, and the ask must answer well inside it. */
const hang = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/change-record", async (original) => {
  const real = await original<typeof import("@/lib/change-record")>();
  return { ...real, readChangeRecord: (...args: Parameters<typeof real.readChangeRecord>) => (hang.on ? new Promise<never>(() => {}) : real.readChangeRecord(...args)) };
});

const db = { ...(await import("@/lib/store/bound/audit")), ...(await import("@/lib/store/bound/people")), ...(await import("@/lib/store/bound/products")) };
const { GET, POST } = await import("./route");
const { GET: auditGET } = await import("../route");
const { changeRecordDir, forgetRecordBuilds } = await import("@/lib/change-record-builds");

/* Next's own pieces in the order router-server.js runs them, as route-compression.test.ts drives them (AFK-14947). */
const nextRequire = createRequire(import.meta.url);
const compression = nextRequire("next/dist/compiled/compression") as () => (req: IncomingMessage, res: import("node:http").ServerResponse, next: () => void) => void;
const { NodeNextRequest, NodeNextResponse } = nextRequire("next/dist/server/base-http/node");
const { sendResponse } = nextRequire("next/dist/server/send-response");

/** Send a route's answer through Next's compression and sendResponse to a reader taking `acceptEncoding`: what reached it, and its bytes as they came. */
async function throughNext(answer: Response, acceptEncoding: string): Promise<{ headers: IncomingMessage["headers"]; bytes: Buffer }> {
  const server = createServer((req, res) => {
    compression()(req, res, () => {});
    void sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), answer);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await new Promise((resolve, reject) => {
      const req = request({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", headers: { "accept-encoding": acceptEncoding } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ headers: res.headers, bytes: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  hang.on = false;
  await forgetRecordBuilds();
});

const ask = (productId: string, format = "html") => `http://hub/api/audit/changes?product=${productId}&month=2026-10&format=${format}`;
const list = (productId: string) => `http://hub/api/audit/changes?product=${productId}`;
const sight = (products: Record<string, string>) => JSON.stringify({ all: null, clients: {}, products });

async function product() {
  return db.createProduct(`shop ${Math.random().toString(36).slice(2)}`);
}

async function admin(name = "Alex Admin") {
  const p = await product();
  const person = await db.signInPerson({ issuer: "https://id.example", subject: Math.random().toString(36).slice(2), name });
  return { p, person, headers: { "x-afk-person": `person:${person.id}`, "x-afk-sight": sight({ [p.id]: "admin" }) } };
}

type Build = { id: string; step: string | null; failed: string | null; readyAt: string | null };

async function ready(productId: string, headers: Record<string, string>): Promise<Build> {
  for (let i = 0; i < 200; i++) {
    const { builds } = (await (await GET(new Request(list(productId), { headers }))).json()) as { builds: Build[] };
    if (builds[0]?.readyAt || builds[0]?.failed) return builds[0];
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the build never ended");
}

describe("POST and GET /api/audit/changes", () => {
  it("refuses a session's or any machine's token, and records nothing", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const p = await product();
    for (const who of ["runner:s1", "mac:m1", "cell:c1"]) {
      expect((await POST(new Request(ask(p.id), { method: "POST", headers: { "x-afk-person": who } }))).status).toBe(403);
      expect((await GET(new Request(list(p.id), { headers: { "x-afk-person": who } }))).status).toBe(403);
    }
    expect(await db.listDecisions({ productId: p.id, kind: "export" })).toEqual([]);
  });

  it("refuses anyone short of an Admin of the product on a hub", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const p = await product();
    const person = await db.signInPerson({ issuer: "https://id.example", subject: "m1", name: "Member" });
    for (const role of ["member", "viewer"]) {
      const headers = { "x-afk-person": `person:${person.id}`, "x-afk-sight": sight({ [p.id]: role }) };
      expect((await POST(new Request(ask(p.id), { method: "POST", headers }))).status).toBe(403);
      expect((await GET(new Request(list(p.id), { headers }))).status).toBe(403);
    }
    expect(await db.listDecisions({ productId: p.id, kind: "export" })).toEqual([]);
  });

  it("answers the ask at once, inside the door's cut, while the build never ends, and records nothing (AFK-5444)", async () => {
    vi.stubEnv("AFK_HUB", "1");
    hang.on = true;
    const { p, headers } = await admin();
    const started = Date.now();
    const res = await POST(new Request(ask(p.id, "json"), { method: "POST", headers }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.status).toBe(202);
    const { build } = (await res.json()) as { build: Build };
    const { builds } = (await (await GET(new Request(list(p.id), { headers }))).json()) as { builds: Build[] };
    expect(builds).toEqual([expect.objectContaining({ id: build.id, readyAt: null, failed: null, step: expect.stringMatching(/^(starting|reading)/) })]);
    expect((await GET(new Request(`${list(p.id)}&export=${build.id}`, { headers }))).status).toBe(404);
    expect(await db.listDecisions({ productId: p.id, kind: "export" })).toEqual([]);
  });

  it("gives an Admin the built record as a page whose policy lets nothing run, or as JSON, plain for Next to compress, and records each download first", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { p, headers } = await admin();
    expect((await POST(new Request(ask(p.id, "html"), { method: "POST", headers }))).status).toBe(202);
    const html = await ready(p.id, headers);
    expect(html.failed).toBeNull();
    const page = await GET(new Request(`${list(p.id)}&export=${html.id}`, { headers }));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-encoding")).toBeNull();
    expect(page.headers.get("content-length")).toBeNull();
    expect(page.headers.get("content-security-policy")).toMatch(/^default-src 'none'/);
    expect(page.headers.get("content-disposition")).toMatch(/^attachment; filename="afk-changes-shop-[a-z0-9-]+-2026-10\.html"$/);
    expect(await page.text()).toContain("Taken");

    // Asking again replaces the build: the page's id no longer finds anything.
    expect((await POST(new Request(ask(p.id, "json"), { method: "POST", headers }))).status).toBe(202);
    const json = await ready(p.id, headers);
    expect((await GET(new Request(`${list(p.id)}&export=${html.id}`, { headers }))).status).toBe(404);
    const taken = await GET(new Request(`${list(p.id)}&export=${json.id}`, { headers }));
    expect(JSON.parse(await taken.text())).toMatchObject({
      format: "afk change record 1",
      product: { id: p.id },
      month: "2026-10",
      takenBy: { name: "Alex Admin" },
      changes: [],
      unread: [],
    });
    const recorded = await db.listDecisions({ productId: p.id, kind: "export" });
    expect(recorded.map((d) => [d.personName, d.kind])).toEqual([
      ["Alex Admin", "export"],
      ["Alex Admin", "export"],
    ]);
    expect(recorded.map((d) => d.what).sort()).toEqual([expect.stringMatching(/for 2026-10 as HTML$/), expect.stringMatching(/for 2026-10 as JSON$/)]);
  });

  it("reaches a reader through Next's compression gzipped once, so one decode is the record, and plain to one that takes no gzip (AFK-14947)", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { p, headers } = await admin();
    const take = async (format: "html" | "json") => {
      await POST(new Request(ask(p.id, format), { method: "POST", headers }));
      const build = await ready(p.id, headers);
      return () => GET(new Request(`${list(p.id)}&export=${build.id}`, { headers }));
    };
    const json = await take("json");
    const zipped = await throughNext(await json(), "gzip, deflate, br");
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(zipped.headers["content-type"]).toBe("application/json; charset=utf-8");
    const once = gunzipSync(zipped.bytes);
    expect([once[0], once[1]]).not.toEqual([0x1f, 0x8b]);
    expect(JSON.parse(once.toString("utf8"))).toMatchObject({ format: "afk change record 1", product: { id: p.id }, month: "2026-10" });
    const plain = await throughNext(await json(), "identity");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(plain.bytes.toString("utf8"))).toMatchObject({ format: "afk change record 1" });

    const html = await take("html");
    const page = await throughNext(await html(), "gzip");
    expect(page.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(page.bytes).toString("utf8")).toContain("Taken");
  });

  it("breaks the download, rather than ending it as though whole, where the stored file won't gunzip or can't be read (AFK-14947)", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { p, headers } = await admin();
    await POST(new Request(ask(p.id, "json"), { method: "POST", headers }));
    const build = await ready(p.id, headers);
    const [file] = readdirSync(changeRecordDir());
    const whole = gzipSync(Buffer.from(JSON.stringify({ rows: Array.from({ length: 5000 }, (_, i) => `row ${i}`) })));
    writeFileSync(path.join(changeRecordDir(), file), whole.subarray(0, whole.length / 2));
    const res = await GET(new Request(`${list(p.id)}&export=${build.id}`, { headers }));
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();

    rmSync(path.join(changeRecordDir(), file));
    const gone = await GET(new Request(`${list(p.id)}&export=${build.id}`, { headers }));
    await expect(gone.text()).rejects.toThrow(/ENOENT/);
  });

  it("lets only the person who asked take the build, and only while they are still an Admin of the product", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { p, headers } = await admin();
    await POST(new Request(ask(p.id, "json"), { method: "POST", headers }));
    const build = await ready(p.id, headers);
    const other = await db.signInPerson({ issuer: "https://id.example", subject: "a2", name: "Other Admin" });
    const theirs = { "x-afk-person": `person:${other.id}`, "x-afk-sight": sight({ [p.id]: "admin" }) };
    expect(((await (await GET(new Request(list(p.id), { headers: theirs }))).json()) as { builds: Build[] }).builds).toEqual([]);
    expect((await GET(new Request(`${list(p.id)}&export=${build.id}`, { headers: theirs }))).status).toBe(404);
    const demoted = { ...headers, "x-afk-sight": sight({ [p.id]: "member" }) };
    expect((await GET(new Request(`${list(p.id)}&export=${build.id}`, { headers: demoted }))).status).toBe(403);
    expect(await db.listDecisions({ productId: p.id, kind: "export" })).toEqual([]);
  });

  it("answers a tab of the release before, which links straight to the file, in words and builds nothing", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { p, headers } = await admin();
    const res = await GET(new Request(ask(p.id, "json"), { headers }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/reload Audit and ask for it again/);
    expect(((await (await GET(new Request(list(p.id), { headers }))).json()) as { builds: Build[] }).builds).toEqual([]);
  });

  it("is offered on Audit's page only at a product's scope, to its Admin", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const p = await product();
    const read = async (q: string, role: string) =>
      ((await (await auditGET(new Request(`http://hub/api/audit?${q}`, { headers: { "x-afk-person": "person:x", "x-afk-sight": sight({ [p.id]: role }) } }))).json()) as { changes: boolean }).changes;
    expect(await read(`product=${p.id}`, "admin")).toBe(true);
    expect(await read(`product=${p.id}`, "member")).toBe(false);
    expect(await read(`client=${p.clientId}`, "admin")).toBe(false);
  });
});
