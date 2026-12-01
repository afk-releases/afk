import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { API_ROUTES } from "./route-manifest";
import { JOIN_BODY_MAX, jsonOrRefusal, MACHINE_BODY_MAX, PROXY_BODY_MAX, readCappedBytes } from "./capped-body";

/**
 * AFK-4077: a route reached by no credential, or only by a runner's, a
 * cell's or a Mac's token, reads its body under a cap and answers 413 past
 * it before parsing it (Security standard, The fence › Routes).
 */

const ROOT = join(__dirname, "..", "..");

const streamed = (bytes: number, url = "http://afk.test/x") =>
  new Request(url, {
    method: "POST",
    body: new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes; i += 64 * 1024) c.enqueue(new Uint8Array(Math.min(64 * 1024, bytes - i)).fill(32));
        c.close();
      },
    }),
    duplex: "half",
  } as RequestInit);

describe("the capped reader", () => {
  it("gives the bytes within the cap and refuses a stream once past it", async () => {
    const within = await readCappedBytes(streamed(4096), 4096);
    expect("bytes" in within && within.bytes.byteLength).toBe(4096);
    expect(await readCappedBytes(streamed(4097), 4096)).toEqual({ tooLarge: true });
  });

  it("answers 413 for a body past the cap, and reads JSON within it", async () => {
    const refused = await jsonOrRefusal(streamed(2048), 1024);
    expect(refused instanceof Response && refused.status).toBe(413);
    expect(await jsonOrRefusal(new Request("http://afk.test/x", { method: "POST", body: '{"a":1}' }), 1024)).toEqual({ json: { a: 1 } });
  });
});

describe("the proxy's own cap", () => {
  it("is next.config.ts's proxyClientMaxBodySize", () => {
    const config = readFileSync(join(ROOT, "next.config.ts"), "utf8");
    const set = /proxyClientMaxBodySize:\s*"(\d+)mb"/.exec(config)?.[1];
    expect(Number(set) * 1024 ** 2).toBe(PROXY_BODY_MAX);
  });
});

describe("every machine route", () => {
  // Each method a machine reaches that may carry a body.
  const machineRoutes = Object.entries(API_ROUTES)
    .filter(([, methods]) => Object.entries(methods).some(([m, rule]) => m !== "GET" && rule?.where.at === "machine"))
    .map(([path]) => path);

  it("reads its body through capped-body.ts, never whole", () => {
    expect(machineRoutes.length).toBeGreaterThan(30);
    const whole = /\b(req|request)\.(json|arrayBuffer|text|formData|blob)\(/;
    const offenders = machineRoutes.filter((path) => {
      const file = join(ROOT, "src", "app", ...path.split("/").filter(Boolean), "route.ts");
      return existsSync(file) && whole.test(readFileSync(file, "utf8"));
    });
    expect(offenders).toEqual([]);
  });

  it("refuses an over-cap join before anything else, at the join's own cap", async () => {
    const { POST: cellJoin } = await import("@/app/api/cells/join/route");
    const { POST: macJoin } = await import("@/app/api/macs/agent/join/route");
    for (const join of [cellJoin, macJoin]) {
      expect((await join(streamed(JOIN_BODY_MAX + 1))).status).toBe(413);
    }
  });

  it("refuses a runner's over-cap body before its token is read", async () => {
    const { POST: hello } = await import("@/app/api/runner/[id]/hello/route");
    const res = await hello(streamed(MACHINE_BODY_MAX + 1), { params: Promise.resolve({ id: "s" }) });
    expect(res.status).toBe(413);
  });
});
