import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { APPIUM_HOLD_MS, newSessionBody, proxyAppium, WDA_START } from "./appium";

/** A lease's Appium endpoint (AFK-695): the lease binds the device, whatever a test asks for. */
describe("a new Appium session through a lease", () => {
  it("leaves the device, its set, its ports and the window to the lease", () => {
    const body = {
      capabilities: {
        alwaysMatch: { platformName: "iOS", "appium:udid": "X", "appium:isHeadless": false, "appium:bundleId": "com.a", "appium:wdaLocalPort": 8100 },
        firstMatch: [{ "appium:simulatorDevicesSetPath": "/elsewhere", "appium:deviceName": "iPhone" }],
      },
    };
    expect(newSessionBody(body)).toEqual({
      capabilities: { alwaysMatch: { platformName: "iOS", "appium:bundleId": "com.a", ...WDA_START }, firstMatch: [{ "appium:deviceName": "iPhone" }] },
    });
  });

  it("passes what is not a session's body as it is", () => {
    expect(newSessionBody(null)).toBeNull();
    expect(newSessionBody({ desiredCapabilities: { udid: "X", app: "a" } })).toEqual({ desiredCapabilities: { app: "a", ...WDA_START } });
  });

  it("sets WebDriverAgent's start whatever a test asks, so one that can't start fails inside afk's hold (AFK-8181)", () => {
    const body = {
      capabilities: {
        firstMatch: [{ "appium:wdaLaunchTimeout": 600_000, "appium:wdaStartupRetries": 9, wdaStartupRetryInterval: 60_000 }],
      },
    };
    expect(newSessionBody(body)).toEqual({ capabilities: { alwaysMatch: WDA_START, firstMatch: [{}] } });
    // Two tries of the launch's timeout and the wait between them, with room for the rest of a session's start.
    const worst = WDA_START["appium:wdaStartupRetries"] * WDA_START["appium:wdaLaunchTimeout"] + WDA_START["appium:wdaStartupRetryInterval"];
    expect(worst).toBeLessThanOrEqual(APPIUM_HOLD_MS - 5_000);
  });
});

/** A lease's Appium standing in: answers what `answer` says, when it says. */
const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});
function appium(answer: (req: IncomingMessage, body: string, res: ServerResponse) => void): { socket: string; seen: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-appium-"));
  const socket = path.join(dir, "appium.sock");
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      answer(req, body, res);
    });
  });
  server.listen(socket);
  ends.push(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { socket, seen };
}
const call = (method: string, p: string, body?: unknown) => ({ method, path: p, headers: new Headers({ "content-type": "application/json" }), body: body ? Buffer.from(JSON.stringify(body)) : null });
const until = async (test: () => boolean) => {
  for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10));
  return test();
};

/** A command held to the door's cut (AFK-8181): Appium's own answer within it, afk's WebDriver error past it. */
describe("a WebDriver command through a lease", () => {
  it("answers with Appium's own answer, error included, within the hold", async () => {
    const { socket } = appium((_req, _body, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: { error: "session not created", message: "Unable to launch WebDriverAgent" } }));
    });
    const said = await proxyAppium(socket, call("POST", "/session", { capabilities: {} }), 2_000);
    expect(said.status).toBe(500);
    expect(JSON.parse(said.body.toString()).value.message).toBe("Unable to launch WebDriverAgent");
  });

  it("answers afk's WebDriver timeout once the hold runs out, saying the command may still run", async () => {
    const { socket } = appium(() => {});
    const from = Date.now();
    const said = await proxyAppium(socket, call("POST", "/session/abc/element", { using: "id", value: "x" }), 300);
    expect(Date.now() - from).toBeLessThan(1_000);
    expect(said.status).toBe(500);
    const value = JSON.parse(said.body.toString()).value;
    expect(value.error).toBe("timeout");
    expect(value.message).toMatch(/did not answer POST \/session\/abc\/element .*whether it happened is unknown/);
  });

  it("ends a session Appium makes after afk answered its start with the timeout", async () => {
    let finish: (() => void) | undefined;
    const { socket, seen } = appium((req, _body, res) => {
      if (req.method === "DELETE") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ value: null }));
        return;
      }
      finish = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ value: { sessionId: "late-1", capabilities: {} } }));
      };
    });
    const said = await proxyAppium(socket, call("POST", "/session", { capabilities: {} }), 200);
    expect(JSON.parse(said.body.toString()).value.error).toBe("timeout");
    expect(await until(() => !!finish)).toBe(true);
    finish!();
    expect(await until(() => seen.includes("DELETE /session/late-1"))).toBe(true);
  });

  it("leaves a late answer to any other command alone", async () => {
    let finish: (() => void) | undefined;
    const { socket, seen } = appium((_req, _body, res) => {
      finish = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ value: { sessionId: "s-9" } }));
      };
    });
    await proxyAppium(socket, call("POST", "/session/s-9/url", { url: "x" }), 200);
    expect(await until(() => !!finish)).toBe(true);
    finish!();
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toEqual(["POST /session/s-9/url"]);
  });
});

describe("a test's environment (AFK-695)", () => {
  it("takes names a shell would, and strings", async () => {
    const { readEnv } = await import("./session-jobs");
    expect(readEnv({ SYNC_URL: "http://x" })).toEqual({ SYNC_URL: "http://x" });
    expect(readEnv(undefined)).toBeUndefined();
    expect(() => readEnv({ "A B": "1" })).toThrow(/not a variable's name/);
    expect(() => readEnv({ A: 1 })).toThrow(/a string/);
    expect(() => readEnv(["A"])).toThrow(/an object/);
  });
});
