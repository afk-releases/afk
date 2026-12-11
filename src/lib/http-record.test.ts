import { describe, expect, it } from "vitest";
import { bytesWords, foldTunnels, prettyBody, readHar, spanWords, tunnelErrorWords, tunnelSummary, tunnelWords } from "./http-exchanges";
import { BODY_MAX, EXCHANGES_MAX, exchangeLine, exchangesOf, readExchanges, scrubbed, stepAt, toHar, walkThrough } from "./http-record";
import { readRunOf } from "./record-read";
import { makeRules } from "./redaction";

const line = (x: object) => JSON.stringify(x);
const request = {
  kind: "request",
  seq: 1,
  started: 1000,
  ms: 12,
  request: {
    method: "POST",
    url: "http://api:3000/orders?token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
    httpVersion: "1.1",
    headers: [
      { name: "Authorization", value: "Bearer abc" },
      { name: "Content-Type", value: "application/json" },
      { name: "Cookie", value: "s=1" },
    ],
    body: '{"coffee":"flat white"}',
    bodySize: 23,
  },
  response: { status: 201, statusText: "Created", headers: [{ name: "Set-Cookie", value: "s=2" }, { name: "Content-Type", value: "application/json" }], body: '{"id":7}', bodySize: 8 },
};

describe("readExchanges (AFK-1865)", () => {
  it("reads what reads as an exchange, in the order they started, and skips the rest", () => {
    const text = [
      line({ ...request, started: 2000 }),
      "not json",
      line({ kind: "webhook", seq: 2, started: 1500, ms: 1, request: { method: "POST", url: "http://127.0.0.1:47101/hook", headers: [], body: "{}", bodySize: 2 }, response: { status: 204, statusText: "No Content", headers: [], body: "", bodySize: 0 } }),
      line({ kind: "tunnel", seq: 3, started: 1200, ms: 50, host: "example.com:443", sent: 10, received: 20 }),
      line({ kind: "other", started: 1 }),
      line({ kind: "request", started: 1, request: { method: "GET" } }),
    ].join("\n");
    const ex = readExchanges(text);
    expect(ex.map((e) => [e.kind, e.started])).toEqual([
      ["tunnel", 1200],
      ["webhook", 1500],
      ["request", 2000],
    ]);
    expect(ex[0].response?.statusText).toBe("Tunnelled, not decrypted");
  });
});

describe("scrubbed (AFK-1865)", () => {
  it("drops credential headers and redacts what is left", () => {
    const [e] = readExchanges(line(request));
    const s = scrubbed(e, makeRules([["flat white", "a fixture's secret"]]));
    expect(s.request.headers.map((h) => h.name)).toEqual(["Content-Type"]);
    expect(s.response?.headers.map((h) => h.name)).toEqual(["Content-Type"]);
    expect(s.request.body).not.toContain("flat white");
    expect(s.request.url).not.toContain("sk-ant-api03");
  });
});

describe("placing exchanges", () => {
  it("finds the step a moment falls in", () => {
    expect(stepAt(5, [10, 20])).toBeNull();
    expect(stepAt(15, [10, 20])).toBe(0);
    expect(stepAt(20, [10, 20])).toBe(1);
  });

  it("walks an http-only journey through its exchanges, step by step", () => {
    const ex = readExchanges([line({ ...request, started: 150 }), line({ ...request, started: 160 })].join("\n"));
    const walk = walkThrough(ex, ["Order", "Pay"], [100, 200]);
    expect(walk.steps).toEqual([
      { title: "Order", offsetMs: 0 },
      { title: "Pay", offsetMs: 6000 },
    ]);
    expect(walk.placed.map((p) => [p.step, p.offsetMs])).toEqual([
      [0, 0],
      [0, 3000],
    ]);
    expect(walk.durationMs).toBe(7500);
  });
});

describe("holding a JSON-RPC exchange (AFK-13855)", () => {
  const mcp = (started: number, message: object, response: object | null) =>
    line({ kind: "request", seq: null, started, ms: 3, request: { method: "POST", url: "http://localhost:7301/mcp", headers: [], body: JSON.stringify(message), bodySize: 0 }, response });
  const answer = (body: string) => ({ status: 200, statusText: "OK", headers: [{ name: "Content-Type", value: "application/json" }], body, bodySize: body.length });

  it("holds a notification for 1 s and a call by how long its parts run, 3 s to 8 s", () => {
    const long = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") }] } });
    const text = [
      mcp(110, { jsonrpc: "2.0", method: "notifications/initialized" }, { status: 202, statusText: "Accepted", headers: [], body: "", bodySize: 0 }),
      mcp(120, { jsonrpc: "2.0", id: 1, method: "tools/list" }, answer(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }))),
      mcp(130, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "t" } }, answer(long)),
    ].join("\n");
    const walk = walkThrough(readExchanges(text), ["Connect"], [100]);
    expect(walk.placed.map((p) => p.offsetMs)).toEqual([0, 1000, 4000]);
    expect(walk.durationMs).toBe(12_000);
  });
});

describe("HTTPS afk passed through unread (AFK-13854)", () => {
  const tunnel = (started: number, host = "registry.npmjs.org:443") => line({ kind: "tunnel", seq: null, started, ms: 40, host, sent: 900, received: 50_000 });

  it("plays for no time: 74 connections and 11 readable exchanges last only what the 11 and the steps take", () => {
    const text = [
      ...Array.from({ length: 74 }, (_, i) => tunnel(10 + i)),
      ...Array.from({ length: 11 }, (_, i) => line({ ...request, started: 150 + i })),
    ].join("\n");
    const walk = walkThrough(readExchanges(text), ["Order", "Pay"], [100, 200]);
    expect(walk.durationMs).toBe(11 * 3000 + 1500);
    expect(walk.steps).toEqual([
      { title: "Order", offsetMs: 0 },
      { title: "Pay", offsetMs: 33_000 },
    ]);
    const readable = walk.placed.filter((p) => p.exchange.kind !== "tunnel");
    expect(readable.map((p) => p.offsetMs)).toEqual(Array.from({ length: 11 }, (_, i) => i * 3000));
    // Each connection takes the offset the next readable exchange takes.
    expect(new Set(walk.placed.filter((p) => p.exchange.kind === "tunnel").map((p) => p.offsetMs))).toEqual(new Set([0]));
  });

  it("plays a step whose only exchanges are connections as an empty step", () => {
    const walk = walkThrough(readExchanges([tunnel(110), tunnel(120), line({ ...request, started: 210 })].join("\n")), ["Install", "Order"], [100, 200]);
    expect(walk.steps).toEqual([
      { title: "Install", offsetMs: 0 },
      { title: "Order", offsetMs: 1500 },
    ]);
    expect(walk.placed.map((p) => [p.exchange.kind, p.offsetMs])).toEqual([
      ["tunnel", 1500],
      ["tunnel", 1500],
      ["request", 1500],
    ]);
    expect(walk.durationMs).toBe(4500);
  });

  it("folds the connections to one host into one row at the first one's place, :443 left off, and says what they carried", () => {
    const har = toHar(
      readExchanges([tunnel(1000), line({ ...request, started: 1500 }), tunnel(2000, "cdn.example:8443"), line({ kind: "tunnel", seq: null, started: 61_000, ms: 600, host: "registry.npmjs.org:443", sent: 100, received: 0, error: "socket hang up" })].join("\n")).map((exchange) => ({ exchange, step: null, offsetMs: 0 })),
    );
    const views = readHar(har);
    expect(views[0].startedMs).toBe(1000);
    const rows = foldTunnels(views.map((e, i) => ({ e, i })));
    expect(rows.map((r) => ("tunnels" in r ? r.tunnels.host : r.exchange.kind))).toEqual(["registry.npmjs.org", "request", "cdn.example:8443"]);
    const npm = rows[0] as Extract<(typeof rows)[number], { tunnels: unknown }>;
    expect(npm.i).toBe(0);
    expect(npm.tunnels.members).toEqual([0, 3]);
    expect(tunnelSummary(npm.tunnels)).toBe("2 connections · 50 KB received");
    expect(tunnelWords(npm.tunnels)).toBe("afk passes HTTPS through without reading it, so it shows only where each connection went and how much it carried: 2 connections over 1 min 1 s, 1 KB sent and 50 KB received.");
    expect(tunnelErrorWords(npm.tunnels)).toBe("1 ended with an error: socket hang up");
    const cdn = rows[2] as typeof npm;
    expect(tunnelSummary(cdn.tunnels)).toBe("1 connection · 50 KB received");
    expect(tunnelErrorWords(cdn.tunnels)).toBeNull();
  });

  it("reads the span from the starts that parse, and leaves it out where none does", () => {
    const doc = JSON.parse(toHar(readExchanges([tunnel(1000), tunnel(5000)].join("\n")).map((exchange) => ({ exchange, step: null, offsetMs: 0 }))));
    doc.log.entries[1].startedDateTime = "not a time";
    const [one] = foldTunnels(readHar(JSON.stringify(doc)).map((e, i) => ({ e, i })));
    expect("tunnels" in one && tunnelWords(one.tunnels)).toContain("2 connections over 0 s,");
    doc.log.entries[0].startedDateTime = "nor this";
    const [none] = foldTunnels(readHar(JSON.stringify(doc)).map((e, i) => ({ e, i })));
    expect("tunnels" in none && tunnelWords(none.tunnels)).toContain("2 connections, 2 KB sent");
  });

  it("chooses the unit after rounding", () => {
    expect([999, 999.6, 1000, 212_400, 999_600, 3_840_000].map(bytesWords)).toEqual(["999 B", "1 KB", "1 KB", "212 KB", "1.0 MB", "3.8 MB"]);
    expect([400, 41_000, 59_600, 227_000].map(spanWords)).toEqual(["0 s", "41 s", "1 min 0 s", "3 min 47 s"]);
  });
});

describe("HAR (AFK-1865)", () => {
  it("is kept as HAR 1.2 and read back as the pages show it", () => {
    const [e] = readExchanges(line(request));
    const har = toHar([{ exchange: e, step: 1, offsetMs: 4200 }]);
    expect(JSON.parse(har).log.version).toBe("1.2");
    const [v] = readHar(har);
    expect(v).toMatchObject({ kind: "request", step: 1, offsetMs: 4200, method: "POST", status: 201, ms: 12 });
    expect(v.request.body).toBe('{"coffee":"flat white"}');
    expect(v.response.body).toBe('{"id":7}');
    expect(readHar("nope")).toEqual([]);
  });

  it("says what it didn't keep: a body past BODY_MAX, and the exchanges past EXCHANGES_MAX (AFK-8984)", () => {
    const long = "x".repeat(BODY_MAX + 10);
    const text = Array.from({ length: EXCHANGES_MAX + 3 }, (_, i) => line({ ...request, started: 1000 + i, response: { ...request.response, body: long, bodySize: long.length } })).join("\n");
    const { exchanges, cut } = exchangesOf(text);
    expect(exchanges).toHaveLength(EXCHANGES_MAX);
    expect(cut).toBe(3);
    expect(exchanges[0].response!.body).toHaveLength(BODY_MAX);
    // A cell hands the line back cut, and the first length rides it.
    const [again] = readExchanges(exchangeLine(exchanges[0]));
    expect(again.response!.cut).toBe(BODY_MAX + 10);
    const har = JSON.parse(toHar(exchanges.map((exchange) => ({ exchange, step: 0, offsetMs: 0 })), 0, cut));
    expect(har.log.comment).toBe("afk kept the first 500 exchanges of this recording, and not the 3 after them");
    expect(har.log.entries[0].response.content.comment).toBe(`afk kept the first 65,536 of this body's ${(BODY_MAX + 10).toLocaleString("en-GB")} characters`);
    expect(har.log.entries[0].request.postData.comment).toBeUndefined();
    // Nothing cut, nothing said.
    expect(JSON.parse(toHar([{ exchange: readExchanges(line(request))[0], step: 0, offsetMs: 0 }])).log.comment).toBeUndefined();
  });

  it("carries a cell's count of the exchanges it didn't keep back to the hub (AFK-8984)", () => {
    expect(readRunOf({ blob: null, terminal: null, exchanges: [], exchangesCut: 12 })?.exchangesCut).toBe(12);
    // A cell from before it says nothing, and reads as nothing cut.
    expect(readRunOf({ blob: null, terminal: null, exchanges: [] })?.exchangesCut).toBe(0);
  });

  it("lays JSON out and leaves anything else as it came", () => {
    expect(prettyBody('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyBody("plain")).toBe("plain");
  });
});

/**
 * Start afk's recording proxy on ports the OS assigns at bind (AFK-7307), never the fixed 47100 and 47101 a
 * journey run uses, which sit in Linux's ephemeral range where any other socket in the check pod can hold them.
 * Resolves with the ports it reports in its `.ready` file once both listeners are bound.
 */
async function startProxy(log: string, env: Record<string, string> = {}) {
  const { spawn } = await import("node:child_process");
  const { existsSync, readFileSync } = await import("node:fs");
  const path = await import("node:path");
  const child = spawn(process.execPath, [path.join(process.cwd(), "plugin/afk/driving/http-rec.cjs"), log], {
    env: { ...process.env, ...env, AFK_RECORD_PROXY_PORT: "0", AFK_RECORD_RECEIVER_PORT: "0" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (d) => (stderr += d));
  const exited = new Promise<never>((_, reject) =>
    child.on("exit", (code, signal) => reject(new Error(`the proxy exited (${signal ?? code}) before it was ready: ${stderr}`))),
  );
  exited.catch(() => {});
  try {
    // The proxy writes `.ready` once both its listeners are bound. A starved check pod can take far longer
    // than 5 s to get there (AFK-6835), so wait up to a minute, and fail at once where it exits instead.
    const ready = (async () => {
      for (const until = Date.now() + 60_000; !existsSync(`${log}.ready`) && child.exitCode === null && child.signalCode === null; ) {
        if (Date.now() > until) throw new Error(`the proxy didn't start within 60 s: ${stderr}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    await Promise.race([ready, exited]);
  } catch (e) {
    child.kill();
    throw e;
  }
  const ports = JSON.parse(readFileSync(`${log}.ready`, "utf8")) as { proxy: number; receiver: number };
  return { child, ports };
}

describe("the recording proxy's own way out (AFK-3699)", () => {
  it("goes through the run's own proxy with its credentials, straight for what the run named direct, and logs neither credential", async () => {
    const http = await import("node:http");
    const net = await import("node:net");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    // The run's own proxy, as a fenced cell's gateway is: it answers plain requests itself, and opens CONNECTs.
    const seen: { url: string; auth: string | undefined }[] = [];
    const upstream = http.createServer((req, res) => {
      seen.push({ url: String(req.url), auth: req.headers["proxy-authorization"] });
      res.end("via the gateway");
    });
    upstream.on("connect", (req, socket) => {
      seen.push({ url: `CONNECT ${req.url}`, auth: req.headers["proxy-authorization"] });
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.on("data", (d) => socket.end(Buffer.concat([Buffer.from("echo:"), d])));
    });
    const direct = http.createServer((_req, res) => res.end("straight"));
    await Promise.all([new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r)), new Promise<void>((r) => direct.listen(0, "127.0.0.1", r))]);
    const up = (upstream.address() as { port: number }).port;
    const straight = (direct.address() as { port: number }).port;
    const dir = mkdtempSync(path.join(tmpdir(), "afk-httprec-"));
    const log = path.join(dir, "http.jsonl");
    let child: import("node:child_process").ChildProcess | undefined;
    try {
      const started = await startProxy(log, { AFK_UPSTREAM_PROXY: `http://run-1:afkgw1.secret@127.0.0.1:${up}`, AFK_UPSTREAM_NO_PROXY: "localhost,127.0.0.1" });
      child = started.child;
      const port = started.ports.proxy;
      const get = (url: string) =>
        new Promise<string>((resolve, reject) => {
          const req = http.request({ host: "127.0.0.1", port, path: url, headers: { host: new URL(url).host } }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve(body));
          });
          req.on("error", reject);
          req.end();
        });
      expect(await get("http://api.example/orders")).toBe("via the gateway");
      expect(await get(`http://127.0.0.1:${straight}/`)).toBe("straight");
      // HTTPS: a tunnel through the gateway, opened by afk's own CONNECT, its bytes passed unread.
      const echoed = await new Promise<string>((resolve, reject) => {
        const s = net.connect(port, "127.0.0.1", () => s.write("CONNECT tls.example:443 HTTP/1.1\r\nHost: tls.example:443\r\n\r\n"));
        let said = "";
        s.on("data", (d) => {
          said += d.toString("latin1");
          if (said.includes("\r\n\r\n") && !said.includes("echo:")) s.write(Buffer.from([0x16, 0x03, 0x01]));
          if (said.includes("echo:")) {
            resolve(said.slice(said.indexOf("echo:")));
            s.destroy();
          }
        });
        s.on("error", reject);
      });
      expect(echoed).toBe("echo:\u0016\u0003\u0001");
      const basic = `Basic ${Buffer.from("run-1:afkgw1.secret").toString("base64")}`;
      expect(seen).toEqual([
        { url: "http://api.example/orders", auth: basic },
        { url: "CONNECT tls.example:443", auth: basic },
      ]);
      await new Promise((r) => setTimeout(r, 100));
      const kept = readFileSync(log, "utf8");
      expect(kept.trim().split("\n")).toHaveLength(3);
      expect(kept).not.toContain("afkgw1.secret");
      expect(kept).not.toContain(Buffer.from("run-1:afkgw1.secret").toString("base64"));
    } finally {
      child?.kill();
      upstream.close();
      direct.close();
    }
  }, 90_000);
});

/**
 * An answer the recording proxy passes on that breaks off after its headers (AFK-10629): its socket closed cleanly
 * after 4 bytes of 8, or reset mid-way through a chunked body. The client's answer breaks too, never left open, ended
 * cleanly or given the proxy's own words as though they were the body.
 */
describe("the recording proxy, where upstream breaks off (AFK-10629)", () => {
  async function through(how: "closes" | "resets" | "whole"): Promise<{ status: number; body: string; ended: "whole" | "broken" | "open" }> {
    const http = await import("node:http");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, how === "resets" ? { "content-type": "text/plain" } : { "content-type": "text/plain", "content-length": "8" });
      res.write("half", () => setTimeout(() => (how === "closes" ? res.socket?.end() : how === "resets" ? res.socket?.resetAndDestroy() : res.end("full")), 20));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const target = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/file`;
    const { child, ports } = await startProxy(path.join(mkdtempSync(path.join(tmpdir(), "afk-httprec-")), "http.jsonl"), { AFK_UPSTREAM_PROXY: "" });
    try {
      return await new Promise((done) => {
        let body = "";
        let status = 0;
        const req = http.request({ host: "127.0.0.1", port: ports.proxy, path: target, agent: false }, (res) => {
          status = res.statusCode ?? 0;
          res.setEncoding("utf8");
          res.on("data", (c: string) => (body += c));
          res.on("end", () => done({ status, body, ended: "whole" }));
          res.on("error", () => done({ status, body, ended: "broken" }));
        });
        req.on("error", () => done({ status, body, ended: "broken" }));
        req.end();
        // Left open, the client would wait on its own idle bound.
        setTimeout(() => {
          done({ status, body, ended: "open" });
          req.destroy();
        }, 3_000);
      });
    } finally {
      child.kill();
      upstream.closeAllConnections();
      upstream.close();
    }
  }

  it("breaks the client's answer when upstream closes cleanly mid-body", async () => {
    expect(await through("closes")).toEqual({ status: 200, body: "half", ended: "broken" });
  }, 90_000);

  it("breaks the client's answer when upstream resets after its headers, never writing the proxy's words into the body", async () => {
    expect(await through("resets")).toEqual({ status: 200, body: "half", ended: "broken" });
  }, 90_000);

  it("passes a whole answer on whole", async () => {
    expect(await through("whole")).toEqual({ status: 200, body: "halffull", ended: "whole" });
  }, 90_000);
});

describe("the recording proxy's ports (AFK-7307)", () => {
  it("starts and catches webhooks on the ports it was given while 47100 and 47101 are held", async () => {
    const http = await import("node:http");
    const net = await import("node:net");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    // Hold the journey run's fixed ports, as another socket in a check pod can. Where something else already
    // holds one, it is held all the same, so the holder's own EADDRINUSE counts.
    const holders = await Promise.all(
      [47100, 47101].map(
        (p) =>
          new Promise<import("node:net").Server | null>((resolve, reject) => {
            const s = net.createServer();
            s.once("error", (e: NodeJS.ErrnoException) => (e.code === "EADDRINUSE" ? resolve(null) : reject(e)));
            s.listen(p, "0.0.0.0", () => resolve(s));
          }),
      ),
    );
    const log = path.join(mkdtempSync(path.join(tmpdir(), "afk-httprec-")), "http.jsonl");
    let child: import("node:child_process").ChildProcess | undefined;
    try {
      const started = await startProxy(log);
      child = started.child;
      const { proxy, receiver } = started.ports;
      expect([proxy, receiver]).not.toContain(47100);
      expect([proxy, receiver]).not.toContain(47101);
      // A webhook sent through the proxy to the receiver's own port is caught, not forwarded to itself.
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: proxy, method: "POST", path: `http://127.0.0.1:${receiver}/hooks/paid`, headers: { host: `127.0.0.1:${receiver}` } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject);
        req.end('{"order":1}');
      });
      expect(status).toBe(204);
      await new Promise((r) => setTimeout(r, 100));
      const [hook] = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(hook).toMatchObject({ kind: "webhook", request: { method: "POST", url: `http://127.0.0.1:${receiver}/hooks/paid`, body: '{"order":1}' } });
    } finally {
      child?.kill();
      for (const h of holders) h?.close();
    }
  }, 90_000);
});
