import { request } from "node:http";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { kiroEntries } from "./gateway/orders";
import { fenceHosts, openKiroFence, ownStream, type TelemetryPost } from "./kiro-fence";

/*
 * AFK-7009: the loopback proxy a call's kiro-cli reaches Kiro through, which
 * tunnels to the account's management and runtime hosts and nowhere else.
 */

/** A CONNECT through the fence: its status line, and what the far end sent back once tunnelled. */
function tunnel(url: string, target: string, send = ""): Promise<{ status: string; echoed: string }> {
  const { port } = new URL(url);
  return new Promise((resolve, reject) => {
    const s = connect(Number(port), "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let got = "";
    s.on("data", (d) => {
      got += d.toString();
      if (got.includes("\r\n\r\n") && send && !got.includes(send)) s.write(send);
      if (!send || got.includes(send) || got.startsWith("HTTP/1.1 403")) {
        s.end();
      }
    });
    s.on("close", () => resolve({ status: got.split("\r\n")[0], echoed: got.split("\r\n\r\n")[1] ?? "" }));
    s.on("error", reject);
  });
}

describe("a Kiro call's fence", () => {
  it("names the account's two hosts in its region", () => {
    expect(fenceHosts("eu-central-1")).toEqual(["management.eu-central-1.kiro.dev", "runtime.eu-central-1.kiro.dev"]);
  });

  it("tunnels to the management and runtime hosts on 443, and refuses every other host or port", async () => {
    const dialled: string[] = [];
    // The far end echoes what it is sent, standing in for Kiro.
    const fence = await openKiroFence("eu-central-1", (host, port) => {
      dialled.push(`${host}:${port}`);
      const far = new PassThrough();
      return far;
    });
    try {
      expect((await tunnel(fence.url, "runtime.eu-central-1.kiro.dev:443", "ping")).status).toBe("HTTP/1.1 200 Connection Established");
      expect((await tunnel(fence.url, "management.eu-central-1.kiro.dev:443")).status).toBe("HTTP/1.1 200 Connection Established");
      for (const target of ["app.kiro.dev:443", "telemetry.eu-central-1.kiro.dev:443", "runtime.us-east-1.kiro.dev:443", "runtime.eu-central-1.kiro.dev:80", "cognito-identity.us-east-1.amazonaws.com:443"]) {
        expect((await tunnel(fence.url, target)).status, target).toBe("HTTP/1.1 403 Forbidden");
      }
      expect(dialled).toEqual(["runtime.eu-central-1.kiro.dev:443", "management.eu-central-1.kiro.dev:443"]);
      expect(fence.refused).toEqual(["app.kiro.dev", "telemetry.eu-central-1.kiro.dev", "runtime.us-east-1.kiro.dev", "runtime.eu-central-1.kiro.dev", "cognito-identity.us-east-1.amazonaws.com"]);
    } finally {
      await fence.close();
    }
  });

  it("refuses a plain request, which is what the telemetry exporter sends it as its endpoint", async () => {
    const fence = await openKiroFence("eu-central-1", () => {
      throw new Error("nothing is dialled");
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(`${fence.url}/v1/metrics`, { method: "POST", headers: { authorization: "Bearer ksk_never_sent" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end("{}");
      });
      expect(status).toBe(403);
      expect(fence.refused).toEqual(["its own telemetry (/v1/metrics)"]);
    } finally {
      await fence.close();
    }
  });

  it("sends the engine's two OTLP POSTs on to the account's own collector with its key, and refuses the rest (AFK-7065)", async () => {
    const sent: TelemetryPost[] = [];
    const fence = await openKiroFence(
      "eu-central-1",
      () => {
        throw new Error("nothing is dialled");
      },
      { key: "ksk_fixture_key", send: async (p) => (sent.push(p), { status: 200, body: Buffer.from("{}") }) },
    );
    const post = (path: string, method = "POST", headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        const req = request(`${fence.url}${path}`, { method, headers: { "content-type": "application/json", "x-kiro-machineid": "m-1", authorization: "Bearer afk-placeholder", cookie: "c", ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end(method === "GET" ? undefined : '{"resourceMetrics":[]}');
      });
    try {
      expect(await post("/v1/metrics")).toBe(200);
      expect(await post("/v1/traces")).toBe(200);
      // The account's region's collector, never the request's Host, with the key over whatever the engine sent.
      expect(await post("/v1/metrics", "POST", { host: "telemetry.us-east-1.kiro.dev" })).toBe(403);
      expect(sent.map((p) => [p.host, p.path])).toEqual([
        ["telemetry.eu-central-1.kiro.dev", "/v1/metrics"],
        ["telemetry.eu-central-1.kiro.dev", "/v1/traces"],
      ]);
      expect(sent[0].headers).toEqual({ "content-type": "application/json", "x-kiro-machineid": "m-1", authorization: "Bearer ksk_fixture_key", "x-kiro-token-type": "API_KEY" });
      expect(sent[0].body.toString()).toBe('{"resourceMetrics":[]}');
      // Any other path or method at its endpoint is refused, as before.
      expect(await post("/v1/logs")).toBe(403);
      expect(await post("/v1/metrics", "GET")).toBe(403);
      expect(sent).toHaveLength(2);
      expect(fence.refused).toEqual(["telemetry.us-east-1.kiro.dev", "its own telemetry (/v1/logs)", "its own telemetry (/v1/metrics)"]);
    } finally {
      await fence.close();
    }
  });

  it("sends no telemetry for a region whose collector the engine doesn't know (AFK-7065)", async () => {
    const fence = await openKiroFence("ap-south-1", () => new PassThrough(), {
      key: "ksk_fixture_key",
      send: async () => {
        throw new Error("nothing is sent");
      },
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(`${fence.url}/v1/metrics`, { method: "POST" }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end("{}");
      });
      expect(status).toBe(403);
    } finally {
      await fence.close();
    }
  });

  it("keeps app.kiro.dev refused, though a session pod's gateway passes it its cloud config (AFK-7095)", () => {
    // A session's Kiro hosts are the fence's two and the cloud config's; the hub's own calls take no org file beside the real key.
    const sessions = kiroEntries("eu-central-1", "slot").map((e) => e.host);
    expect(sessions).toContain("app.kiro.dev");
    expect(fenceHosts("eu-central-1")).toEqual(sessions.filter((h) => h !== "app.kiro.dev"));
    expect(fenceHosts("eu-central-1")).not.toContain("app.kiro.dev");
  });
});

describe("the fence's own stream over a socket (AFK-10700)", () => {
  it("relays both ways, errors a write once the socket beneath has gone, and destroys the socket with it", async () => {
    const under = new PassThrough();
    const own = ownStream(under);
    const read = new Promise<string>((r) => own.once("data", (c: Buffer) => r(c.toString())));
    under.write("from kiro-cli");
    expect(await read).toBe("from kiro-cli");
    const wrote = new Promise<string>((r) => under.once("data", (c: Buffer) => r(c.toString())));
    own.write("to kiro-cli");
    expect(await wrote).toBe("to kiro-cli");
    under.destroy();
    const err = await new Promise<NodeJS.ErrnoException>((r) => {
      own.once("error", r);
      own.once("close", () => r(Object.assign(new Error("closed"), { code: "CLOSED" })));
      own.write("into nothing");
    });
    expect(["ECONNRESET", "CLOSED", "ERR_STREAM_DESTROYED"]).toContain(err.code);
    const other = new PassThrough();
    ownStream(other).destroy();
    expect(other.destroyed).toBe(true);
  });
});
