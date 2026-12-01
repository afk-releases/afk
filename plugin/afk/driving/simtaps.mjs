// simtaps.mjs <set> <udid> <out dir> <listen socket> <companion socket> — a
// journey's simulator, recorded while its slow run drives it (AFK-1864): run
// by afk's journey script inside the Mac job's own place, beside the device
// and idb's companion it started, never by the product.
//
// - **The screen**, by `simctl io recordVideo` into <out>/sim.mp4. Once simctl
//   says it has started, <out>/sim.json is written: { zero, scale }, the
//   file's t = 0 by this process's clock and the device's pixels per point.
//   Once the recording is stopped it is written again with `stopped`, when it
//   was told to stop: simctl ends its file then, so the composer places the
//   file by its own duration back from there, not by when simctl said it
//   started, which a VM can say late (AFK-3885).
// - **The taps**, by an HTTP/2 proxy on <listen socket> in front of the
//   companion on <companion socket>, which the run's command is given as its
//   IDB_COMPANION. Every RPC passes through as it is; the `hid` stream's
//   messages are also read as they pass, and each touch DOWN, UP and swipe is
//   appended to <out>/taps.jsonl with its point in points and the time it
//   arrived: { at, kind: "down" | "up" | "swipe", x, y, x2?, y2?, duration? }.
//   The socket is the job's own, its mode 600, and goes when this does.
//
// Every stamp is this Mac's own clock, the one the run's Playwright marks its
// steps by, so no tunnel's latency comes between a tap and its frame.
//
// SIGTERM or SIGINT stops the recording (simctl is sent SIGINT, which
// finishes the file) and closes the proxy, then it exits. It prints
// `simtaps: ready` once both are up, which the journey script waits for.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

/* ---------- idb's hid messages, read off the wire ---------- */

/** A protobuf message's fields, by number: varints as numbers, doubles as numbers, length-delimited as bytes. */
export function fields(buf) {
  const out = new Map();
  let i = 0;
  const varint = () => {
    let n = 0;
    let shift = 0;
    for (;;) {
      if (i >= buf.length) throw new Error("truncated varint");
      const b = buf[i++];
      n += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return n;
      shift += 7;
    }
  };
  while (i < buf.length) {
    const key = varint();
    const no = Math.floor(key / 8);
    const type = key & 7;
    let value;
    if (type === 0) value = varint();
    else if (type === 1) {
      if (i + 8 > buf.length) throw new Error("truncated double");
      value = buf.readDoubleLE(i);
      i += 8;
    } else if (type === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error("truncated field");
      value = buf.subarray(i, i + len);
      i += len;
    } else if (type === 5) {
      i += 4;
      continue;
    } else throw new Error(`wire type ${type} is not one idb sends`);
    out.set(no, value);
  }
  return out;
}

const point = (b) => {
  const f = b ? fields(b) : new Map();
  return { x: f.get(1) ?? 0, y: f.get(2) ?? 0 };
};

/**
 * One `HIDEvent` (idb.proto): a touch press with its point and direction, or
 * a swipe from a point to a point. A button, a key or a delay is nothing to
 * draw, and null.
 */
export function hidEvent(buf) {
  const ev = fields(buf);
  const press = ev.get(1);
  if (press) {
    const p = fields(press);
    const action = p.get(1) ? fields(p.get(1)) : new Map();
    const touch = action.get(1);
    if (!touch) return null;
    const at = point(fields(touch).get(1));
    return { kind: (p.get(2) ?? 0) === 1 ? "up" : "down", x: at.x, y: at.y };
  }
  const swipe = ev.get(2);
  if (swipe) {
    const s = fields(swipe);
    const a = point(s.get(1));
    const b = point(s.get(2));
    return { kind: "swipe", x: a.x, y: a.y, x2: b.x, y2: b.y, duration: s.get(6) ?? 0 };
  }
  return null;
}

/** Cuts a gRPC request stream into its messages (a 5-byte prefix each), as its chunks arrive. */
export function grpcMessages(onMessage) {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 5) {
      const len = pending.readUInt32BE(1);
      if (pending.length < 5 + len) break;
      const compressed = pending[0] === 1;
      const message = pending.subarray(5, 5 + len);
      pending = pending.subarray(5 + len);
      if (!compressed) onMessage(message);
    }
  };
}

/* ---------- the proxy ---------- */

const HOP = new Set([":method", ":path", ":scheme", ":authority", ":status", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "host"]);
const pass = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k)));

/**
 * An HTTP/2 proxy on `listen` for the companion on `upstream`, which logs
 * each touch of a `hid` stream through `log`. Resolves once it listens.
 */
export async function tapProxy(listen, upstream, log) {
  let session = null;
  const client = () => {
    if (session && !session.closed && !session.destroyed) return session;
    session = http2.connect("http://localhost", { createConnection: () => net.connect(upstream) });
    session.on("error", () => {});
    return session;
  };
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const up = client().request({ ...pass(headers), ":method": headers[":method"], ":path": headers[":path"] });
    if (headers[":path"] === "/idb.CompanionService/hid") {
      const read = grpcMessages((m) => {
        try {
          const ev = hidEvent(m);
          if (ev) log({ at: Date.now(), ...ev });
        } catch {
          // A message it can't read is passed on, not logged.
        }
      });
      stream.on("data", read);
    }
    stream.pipe(up);
    up.on("response", (h) => {
      if (stream.destroyed) return;
      stream.respond({ ...pass(h), ":status": h[":status"] ?? 200 }, { waitForTrailers: true });
      up.pipe(stream);
    });
    let trailers = {};
    up.on("trailers", (t) => (trailers = pass(t)));
    stream.on("wantTrailers", () => stream.sendTrailers(trailers));
    up.on("error", () => stream.destroy());
    stream.on("error", () => up.destroy());
    stream.on("close", () => up.close());
  });
  fs.rmSync(listen, { force: true });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listen, resolve);
  });
  fs.chmodSync(listen, 0o600);
  return {
    close: () =>
      new Promise((resolve) => {
        session?.close();
        server.close(() => resolve());
        setTimeout(resolve, 2000).unref();
      }),
  };
}

/* ---------- the device ---------- */

/** The device's pixels per point: its device type's `mainScreenScale`, or null where it can't be read. */
async function deviceScale(set, udid) {
  try {
    const { stdout: devices } = await exec("xcrun", ["simctl", "--set", set, "list", "devices", "-j"]);
    const device = Object.values(JSON.parse(devices).devices ?? {}).flat().find((d) => d.udid === udid);
    if (!device?.deviceTypeIdentifier) return null;
    const { stdout: types } = await exec("xcrun", ["simctl", "list", "devicetypes", "-j"]);
    const type = (JSON.parse(types).devicetypes ?? []).find((t) => t.identifier === device.deviceTypeIdentifier);
    if (!type) return null;
    const plist = path.join(type.bundlePath, "Contents", "Resources", "profile.plist");
    const { stdout } = await exec("/usr/bin/plutil", ["-extract", "mainScreenScale", "raw", plist]);
    const scale = Number(stdout.trim());
    return scale > 0 ? scale : null;
  } catch {
    return null;
  }
}

async function main([set, udid, out, listen, upstream]) {
  if (!set || !udid || !out || !listen || !upstream) {
    console.error("usage: simtaps.mjs <set> <udid> <out dir> <listen socket> <companion socket>");
    process.exit(1);
  }
  fs.mkdirSync(out, { recursive: true });
  const taps = fs.openSync(path.join(out, "taps.jsonl"), "a");
  const proxy = await tapProxy(listen, upstream, (e) => fs.writeSync(taps, `${JSON.stringify(e)}\n`));
  const scale = await deviceScale(set, udid);
  const rec = spawn("xcrun", ["simctl", "--set", set, "io", udid, "recordVideo", "--codec=h264", "--force", path.join(out, "sim.mp4")], { stdio: ["ignore", "ignore", "pipe"] });
  const start = path.join(out, "sim.json");
  const write = (o) => {
    fs.writeFileSync(`${start}.tmp`, JSON.stringify(o));
    fs.renameSync(`${start}.tmp`, start);
  };
  let zero = null;
  let said = "";
  const started = new Promise((resolve, reject) => {
    rec.stderr.on("data", (d) => {
      said += d.toString();
      if (/Recording started/.test(said)) resolve(Date.now());
    });
    rec.on("exit", (code) => reject(new Error(`simctl's recording exited ${code} before it started: ${said.trim().slice(-400)}`)));
  });
  const ended = new Promise((resolve) => rec.on("exit", () => resolve()));
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    let stopped = null;
    if (rec.exitCode === null && rec.signalCode === null) {
      stopped = Date.now();
      rec.kill("SIGINT");
    }
    await Promise.race([ended, new Promise((r) => setTimeout(r, 15_000))]);
    if (zero !== null && stopped !== null && rec.exitCode !== null) write({ zero, scale, stopped });
    await proxy.close();
    fs.rmSync(listen, { force: true });
    fs.closeSync(taps);
    process.exit(0);
  };
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => void stop());
  try {
    zero = await started;
  } catch (e) {
    console.error(`simtaps: ${e.message}`);
    await proxy.close();
    process.exit(2);
  }
  write({ zero, scale });
  console.log("simtaps: ready");
}

// Run as a script, from any path: a VM reads the kit at /Volumes/My Shared Files/…, whose spaces a URL's
// pathname percent-encodes, and node names the module by its real path, past any link on the way.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
