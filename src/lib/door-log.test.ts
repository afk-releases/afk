import { connect, createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bucketOf } from "./route-judge";
import { causeOf, ENTRY, EXPORT_PATH, handleDoorStream, MAX_BODY, readDoorLog, readEntry, takeDoorCauses, takeDoorTallies, tallyDoor } from "./door-log";
import { log } from "./log";

/* An OTLP ExportLogsServiceRequest as Envoy's OpenTelemetry sink writes it, encoded by hand. */
const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n > 127) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
};
const field = (n: number, bytes: Uint8Array | number[]) => [...varint(n * 8 + 2), ...varint(bytes.length), ...bytes];
const str = (s: string) => [...Buffer.from(s, "utf8")];
const anyString = (s: string) => field(1, str(s));
const anyInt = (n: number) => [...varint(3 * 8), ...varint(n)];
const kv = (k: string, v: number[]) => field(6, [...field(1, str(k)), ...field(2, v)]);

type Attrs = Record<string, string | number>;
const record = (attrs: Attrs) =>
  field(
    2,
    [
      // time_unix_nano, a fixed64, and a body: both skipped.
      ...varint(1 * 8 + 1), 1, 2, 3, 4, 5, 6, 7, 8,
      ...field(5, anyString("ignored body")),
      ...Object.entries(attrs).flatMap(([k, v]) => kv(k, typeof v === "number" ? anyInt(v) : anyString(v))),
    ],
  );
const exportOf = (...records: Attrs[]) => {
  // A resource carrying Envoy's labels, and the sink's own attributes on each record.
  const resource = field(1, kv("node_name", anyString("door")).map((b, i) => (i === 0 ? 1 * 8 + 2 : b)));
  const scope = field(2, records.flatMap(record));
  return Uint8Array.from(field(1, [...resource, ...scope]));
};
const framed = (...messages: Uint8Array[]) =>
  Buffer.concat(messages.map((m) => Buffer.concat([Buffer.from([0, (m.length >>> 24) & 255, (m.length >>> 16) & 255, (m.length >>> 8) & 255, m.length & 255]), Buffer.from(m)])));

const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";
const entry = (over: Attrs = {}): Attrs => ({
  method: "POST",
  path: "/api/release",
  status: "504",
  duration: "15002",
  user_agent: PERSON,
  "k8s.pod.name": "envoy-afk-afk-hub-abc",
  "k8s.namespace.name": "envoy-gateway-system",
  ...over,
});

const AT = Date.parse("2026-11-03T07:25:00.000Z");

beforeEach(() => {
  takeDoorTallies();
  takeDoorCauses();
});

describe("reading the door's entries (AFK-4641)", () => {
  it("reads the seven fields through its table, and drops every other attribute", () => {
    expect(Object.keys(ENTRY).sort()).toEqual(["details", "duration", "flags", "method", "path", "status", "user_agent"]);
    const [e] = readDoorLog(framed(exportOf(entry({ cookie: "afk=secret", "x-forwarded-for": "203.0.113.9" }))));
    expect(e).toEqual({ method: "POST", path: "/api/release", status: 504, duration: 15002, user_agent: PERSON });
  });

  it("takes integer attributes as Envoy may type them, and skips a record missing a field it needs", () => {
    expect(readEntry({ method: "GET", path: "/", status: 200, duration: 12 })).toEqual({ method: "GET", path: "/", status: 200, duration: 12, user_agent: "" });
    expect(readEntry({ method: "GET", path: "/", status: 200 })).toBeNull();
    expect(readEntry({ method: "GET", path: "/", status: "abc", duration: 1 })).toBeNull();
    expect(readEntry({ method: "GET", path: "/", status: 700, duration: 1 })).toBeNull();
    const body = framed(exportOf(entry(), { method: "GET", path: "/" }, entry({ status: 502 })));
    expect(readDoorLog(body).map((e) => e.status)).toEqual([504, 502]);
  });

  it("refuses a body it can't read: a compressed frame, a cut one, a field past its message", () => {
    const m = exportOf(entry());
    const compressed = framed(m);
    compressed[0] = 1;
    expect(() => readDoorLog(compressed)).toThrow(/compressed/);
    expect(() => readDoorLog(framed(m).subarray(0, 20))).toThrow(/cut short/);
    expect(() => readDoorLog(framed(Uint8Array.from([0x0a, 0x7f, 0x01])))).toThrow(/past its message/);
  });
});

describe("the door's tally (AFK-4641)", () => {
  it("keeps hourly counts by route pattern, method, status and software or person, never the path or user agent", () => {
    const kept = tallyDoor(
      [
        { method: "POST", path: "/api/release", status: 504, duration: 15002, user_agent: PERSON },
        { method: "POST", path: "/api/release", status: 504, duration: 15001, user_agent: PERSON },
        { method: "GET", path: "/api/todos/AFK-4641?secret=1", status: 200, duration: 40, user_agent: "curl/8.5.0" },
        { method: "HEAD", path: "/api/todos/AFK-1", status: 200, duration: 3, user_agent: "curl/8.5.0" },
        // Zot's and OpenBao's paths on the machines hostname are no route of afk's.
        { method: "GET", path: "/v2/library/node/blobs/sha256:abc", status: 200, duration: 900, user_agent: "containerd" },
        { method: "GET", path: "/_next/static/chunk.js", status: 200, duration: 2, user_agent: PERSON },
      ],
      AT,
    );
    expect(kept).toBe(4);
    const rows = takeDoorTallies();
    expect(rows.map(({ histogram, ...r }) => r)).toEqual([
      { hour: "2026-11-03T07:00:00.000Z", method: "POST", route: "/api/release", status: 504, automated: false, requests: 2 },
      { hour: "2026-11-03T07:00:00.000Z", method: "GET", route: "/api/todos/[id]", status: 200, automated: true, requests: 2 },
    ]);
    expect(rows[0].histogram[bucketOf(15002)]).toBe(2);
    expect(JSON.stringify(rows)).not.toMatch(/AFK-4641|secret|curl|Mozilla/);
    expect(takeDoorTallies()).toEqual([]);
  });
});

describe("why the door answered as it did (AFK-5335)", () => {
  const UF = "upstream_reset_before_response_started{connection_timeout}";

  it("reads the response flags and details as one cause of known words", () => {
    const [e] = readDoorLog(framed(exportOf(entry({ status: "503", flags: "UF,URX", details: UF }))));
    expect(e).toMatchObject({ status: 503, flags: "UF,URX", details: UF });
    expect(causeOf(e.flags, e.details)).toBe("UF,URX upstream_reset_before_response_started{connection_timeout}");
    expect(causeOf("UH", "no_healthy_upstream")).toBe("UH no_healthy_upstream");
    expect(causeOf("-", "via_upstream")).toBe("- via_upstream");
    expect(causeOf("UF", "upstream_reset_before_response_started{remote_connection_failure|delayed_connect_error:_111}")).toBe(
      "UF upstream_reset_before_response_started{remote_connection_failure}",
    );
    expect(causeOf("UT", undefined)).toBe("UT -");
  });

  it("keeps nothing of another shape, so no address or path reaches the cause", () => {
    expect(causeOf("UF; 10.244.3.17:2350", "upstream_reset_before_response_started{10.244.3.17:2350}")).toBe("? ?");
    expect(causeOf("-", "via_upstream /api/todos/AFK-1")).toBe("- ?");
  });

  it("reads an entry from a door whose format predates them as an unknown cause", () => {
    const [e] = readDoorLog(framed(exportOf(entry())));
    expect(e).toEqual({ method: "POST", path: "/api/release", status: 504, duration: 15002, user_agent: PERSON });
    expect(causeOf(e.flags, e.details)).toBe("unknown");
  });

  it("tallies the causes of the answers that failed, a 5xx or none, by the reading's key", () => {
    tallyDoor(
      [
        { method: "POST", path: "/api/terminal/ticket", status: 503, duration: 10_001, user_agent: PERSON, flags: "UF", details: UF },
        { method: "POST", path: "/api/terminal/ticket", status: 503, duration: 10_002, user_agent: PERSON, flags: "UF", details: UF },
        { method: "POST", path: "/api/terminal/ticket", status: 503, duration: 1, user_agent: PERSON, flags: "UH", details: "no_healthy_upstream" },
        { method: "GET", path: "/api/status", status: 0, duration: 9_000, user_agent: PERSON, flags: "DC", details: "downstream_remote_disconnect" },
        { method: "GET", path: "/api/status", status: 504, duration: 15_000, user_agent: PERSON },
        { method: "POST", path: "/api/terminal/ticket", status: 200, duration: 40, user_agent: PERSON, flags: "-", details: "via_upstream" },
      ],
      AT,
    );
    const at = { hour: "2026-11-03T07:00:00.000Z", automated: false };
    expect(takeDoorCauses()).toEqual([
      { ...at, method: "POST", route: "/api/terminal/ticket", status: 503, cause: "UF upstream_reset_before_response_started{connection_timeout}", requests: 2 },
      { ...at, method: "POST", route: "/api/terminal/ticket", status: 503, cause: "UH no_healthy_upstream", requests: 1 },
      { ...at, method: "GET", route: "/api/status", status: 0, cause: "DC downstream_remote_disconnect", requests: 1 },
      { ...at, method: "GET", route: "/api/status", status: 504, cause: "unknown", requests: 1 },
    ]);
    expect(takeDoorTallies().reduce((n, r) => n + r.requests, 0)).toBe(6);
    expect(takeDoorCauses()).toEqual([]);
  });
});

describe("the door's log listener (AFK-4641)", () => {
  let server: Http2Server;
  let url: string;
  beforeEach(async () => {
    server = createServer();
    server.on("stream", (stream, headers) => handleDoorStream(stream, headers, () => AT));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = (headers: Record<string, string>, body: Buffer) =>
    new Promise<{ status: number | undefined; grpc: string | undefined; data: Buffer }>((resolve, reject) => {
      const client = connect(url);
      client.on("error", reject);
      const req = client.request({ ":method": "POST", ":path": EXPORT_PATH, "content-type": "application/grpc", ...headers });
      let status: number | undefined;
      let grpc: string | undefined;
      const data: Buffer[] = [];
      req.on("response", (h) => {
        status = Number(h[":status"]);
        if (h["grpc-status"] !== undefined) grpc = String(h["grpc-status"]);
      });
      req.on("trailers", (t) => (grpc = String(t["grpc-status"])));
      req.on("data", (c: Buffer) => data.push(c));
      req.on("close", () => {
        client.close();
        resolve({ status, grpc, data: Buffer.concat(data) });
      });
      req.on("error", () => {});
      req.end(body);
    });

  it("answers the export with an empty response, and tallies what it carried", async () => {
    const res = await call({}, framed(exportOf(entry(), entry({ status: "200", duration: "30" }))));
    expect(res).toEqual({ status: 200, grpc: "0", data: Buffer.alloc(5) });
    const rows = takeDoorTallies();
    expect(rows.map((r) => [r.route, r.status, r.requests])).toEqual([
      ["/api/release", 504, 1],
      ["/api/release", 200, 1],
    ]);
  });

  it("answers no other call, and serves nothing it keeps", async () => {
    const res = await call({ ":path": "/api/door-readings" }, Buffer.alloc(0));
    expect(res.grpc).toBe("12");
    const get = await call({ ":method": "GET", ":path": EXPORT_PATH }, Buffer.alloc(0));
    expect(get.grpc).toBe("12");
    expect(takeDoorTallies()).toEqual([]);
  });

  it("refuses a body over the cap before parsing any of it", async () => {
    const big = framed(exportOf(...Array.from({ length: 2_000 }, () => entry({ path: `/api/release${"x".repeat(100)}` }))));
    expect(big.length).toBeGreaterThan(MAX_BODY);
    const res = await call({}, big);
    expect(res.grpc).toBe("8");
    expect(takeDoorTallies()).toEqual([]);
  });

  it("refuses a body it can't read, and logs nothing of it", async () => {
    const spy = vi.spyOn(log, "error");
    const res = await call({}, Buffer.from([0, 0, 0, 0, 9, 1, 2]));
    expect(res.grpc).toBe("3");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
