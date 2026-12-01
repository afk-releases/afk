import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The kit's simulator recorder (AFK-1864): `plugin/afk/driving/simtaps.mjs`,
 * which a journey's Mac job runs beside the device. Here its tap proxy sits
 * between a client and a stand-in companion on Unix sockets, as it does in
 * the job: every RPC passes through whole, trailers included, and each touch
 * of a `hid` stream is logged with its point.
 */

type Tap = { at: number; kind: string; x: number; y: number; x2?: number; y2?: number; duration?: number };
const kitPath = path.resolve(__dirname, "..", "..", "plugin", "afk", "driving", "simtaps.mjs");
const simtaps = (await import(/* @vite-ignore */ kitPath)) as {
  hidEvent: (b: Buffer) => Omit<Tap, "at"> | null;
  grpcMessages: (on: (m: Buffer) => void) => (chunk: Buffer) => void;
  tapProxy: (listen: string, upstream: string, log: (e: Tap) => void) => Promise<{ close: () => Promise<void> }>;
};

const root = mkdtempSync(path.join(tmpdir(), "afk-simtaps-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/* A protobuf writer for idb's HIDEvent, the fields its proto numbers them by. */
const varint = (n: number) => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
};
const field = (no: number, body: Buffer) => Buffer.concat([varint(no * 8 + 2), varint(body.length), body]);
const double = (no: number, v: number) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v);
  return Buffer.concat([varint(no * 8 + 1), b]);
};
const point = (x: number, y: number) => Buffer.concat([double(1, x), double(2, y)]);
const press = (x: number, y: number, up: boolean) => field(1, Buffer.concat([field(1, field(1, field(1, point(x, y)))), varint(2 * 8), varint(up ? 1 : 0)]));
const swipe = (a: [number, number], b: [number, number], duration: number) => field(2, Buffer.concat([field(1, point(...a)), field(2, point(...b)), double(6, duration)]));
const home = () => field(1, Buffer.concat([field(1, field(2, Buffer.concat([varint(8), varint(1)]))), varint(16), varint(0)]));
const frame = (m: Buffer) => {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(m.length, 1);
  return Buffer.concat([head, m]);
};

describe("idb's hid messages, read off the wire (AFK-1864)", () => {
  it("reads a touch's press with its point and direction, a swipe's ends, and skips a button", () => {
    expect(simtaps.hidEvent(press(120.5, 640, false))).toEqual({ kind: "down", x: 120.5, y: 640 });
    expect(simtaps.hidEvent(press(120.5, 640, true))).toEqual({ kind: "up", x: 120.5, y: 640 });
    expect(simtaps.hidEvent(swipe([10, 700], [10, 200], 0.4))).toEqual({ kind: "swipe", x: 10, y: 700, x2: 10, y2: 200, duration: 0.4 });
    expect(simtaps.hidEvent(home())).toBeNull();
  });

  it("cuts a gRPC stream into its messages however its chunks fall", () => {
    const got: Buffer[] = [];
    const feed = simtaps.grpcMessages((m) => got.push(m));
    const bytes = Buffer.concat([frame(press(1, 2, false)), frame(press(1, 2, true))]);
    for (let i = 0; i < bytes.length; i += 7) feed(bytes.subarray(i, i + 7));
    expect(got.map((m) => simtaps.hidEvent(m)?.kind)).toEqual(["down", "up"]);
  });
});

describe("the tap proxy in front of idb's companion (AFK-1864)", () => {
  it("passes every RPC through, trailers included, and logs each touch of a hid stream as it arrives", async () => {
    // A directory of its own for each attempt: a retry after a failure
    // listens afresh rather than on a socket the first attempt left (AFK-4291).
    const dir = mkdtempSync(path.join(root, "proxy-"));
    const upstream = path.join(dir, "c.sock");
    const listen = path.join(dir, "p.sock");
    const received: Buffer[] = [];
    const companion = http2.createServer();
    companion.on("stream", (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        received.push(Buffer.concat(chunks));
        stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
        stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0", "grpc-message": String(headers[":path"]) }));
        stream.end(frame(Buffer.from("answer")));
      });
    });
    await new Promise<void>((r) => companion.listen(upstream, r));
    let proxy: { close: () => Promise<void> } | undefined;
    let client: http2.ClientHttp2Session | undefined;
    try {
      const taps: Tap[] = [];
      proxy = await simtaps.tapProxy(listen, upstream, (e) => taps.push(e));
      expect(statSync(listen).mode & 0o777).toBe(0o600);

      const session = http2.connect("http://localhost", { createConnection: () => net.connect(listen) });
      client = session;
      // Each write waits until `until(i)` holds, so a hid stream's next frame
      // goes only once the proxy has logged the last: a proxy that stamped
      // its taps when the stream ended would never let the stream end.
      const call = (p: string, writes: Buffer[], until: (i: number) => boolean = () => true) =>
        new Promise<{ body: Buffer; trailers: http2.IncomingHttpHeaders; ended: number }>((resolve, reject) => {
          const req = session.request({ ":method": "POST", ":path": p, "content-type": "application/grpc", te: "trailers" });
          const body: Buffer[] = [];
          let trailers: http2.IncomingHttpHeaders = {};
          let ended = 0;
          req.on("data", (c: Buffer) => body.push(c));
          req.on("trailers", (t) => (trailers = t));
          req.on("end", () => resolve({ body: Buffer.concat(body), trailers, ended }));
          req.on("error", reject);
          const send = (i: number, since = Date.now()) => {
            if (i > 0 && !until(i - 1)) {
              if (Date.now() - since > 5_000) return reject(new Error(`no tap for write ${i - 1} while its stream was open`));
              return setTimeout(() => send(i, since), 1);
            }
            if (i === writes.length) {
              ended = Date.now();
              return req.end();
            }
            req.write(writes[i]);
            setTimeout(() => send(i + 1), 1);
          };
          send(0);
        });

      const hid = [frame(press(200, 400, false)), frame(press(200, 400, true)), frame(swipe([5, 600], [5, 100], 0.3))];
      const t0 = Date.now();
      // The clock passes each tap's stamp before the next write, so each
      // stamp is its own: a timer alone can fire in the same millisecond.
      const answered = await call("/idb.CompanionService/hid", hid, (i) => taps.length > i && Date.now() > taps[i].at);
      expect(answered.body).toEqual(frame(Buffer.from("answer")));
      expect(answered.trailers).toMatchObject({ "grpc-status": "0", "grpc-message": "/idb.CompanionService/hid" });
      expect(received[0]).toEqual(Buffer.concat(hid));
      expect(taps.map(({ at: _at, ...t }) => t)).toEqual([
        { kind: "down", x: 200, y: 400 },
        { kind: "up", x: 200, y: 400 },
        { kind: "swipe", x: 5, y: 600, x2: 5, y2: 100, duration: 0.3 },
      ]);
      // Stamped as each arrives, not when the stream ends: the stamps climb,
      // and the first comes before the client ended the stream.
      const at = taps.map((t) => t.at);
      expect(at[0]).toBeGreaterThanOrEqual(t0);
      expect(at[1]).toBeGreaterThan(at[0]);
      expect(at[2]).toBeGreaterThan(at[1]);
      expect(at[0]).toBeLessThan(answered.ended);
      expect(at[2]).toBeLessThan(answered.ended);

      // Any other RPC passes as it is, and logs nothing.
      const describe = await call("/idb.CompanionService/describe", [frame(Buffer.from("q"))]);
      expect(describe.trailers["grpc-message"]).toBe("/idb.CompanionService/describe");
      expect(received[1]).toEqual(frame(Buffer.from("q")));
      expect(taps).toHaveLength(3);
    } finally {
      client?.destroy();
      await proxy?.close();
      await new Promise<void>((r) => companion.close(() => r()));
    }
  });
});

describe("run as a script", () => {
  it("runs from a path with spaces, as a VM's read-only mount gives it (AFK-3514)", () => {
    const dir = path.join(root, "My Shared Files", "in", "afk-kit");
    mkdirSync(dir, { recursive: true });
    copyFileSync(kitPath, path.join(dir, "simtaps.mjs"));
    // With no arguments, main says how to call it and exits 1; a script that never reached main would exit 0, silent.
    let said = "";
    let code = 0;
    try {
      execFileSync(process.execPath, [path.join(dir, "simtaps.mjs")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { status: number; stderr: string };
      code = err.status;
      said = err.stderr;
    }
    expect(code).toBe(1);
    expect(said).toMatch(/usage: simtaps\.mjs <set> <udid> <out dir> <listen socket> <companion socket>/);
  });
});
