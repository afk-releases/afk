import { Agent, request } from "node:http";

/**
 * A lease's Appium endpoint (AFK-695): an HTTP path on afk, behind the
 * session's runner token, proxied to the Appium its Mac's agent runs for that
 * lease. afk reaches that Appium through a Unix socket of its own, tunnelled
 * per connection through the agent as the companion is (AFK-681), and keeps
 * the connections alive, so a test's hundreds of commands do not each wait a
 * poll for a tunnel.
 */

/**
 * The capabilities a lease's Appium sets for itself (the device, its set,
 * its ports, no Simulator.app window): a client's own are dropped, so a
 * session's test cannot reach another device or open a window over the Mac's
 * user.
 */
const PINNED = [
  "udid",
  "simulatorDevicesSetPath",
  "wdaLocalPort",
  "mjpegServerPort",
  "webDriverAgentUrl",
  "isHeadless",
  "usePreinstalledWDA",
  "prebuiltWDAPath",
  "wdaLaunchTimeout",
  "wdaStartupRetries",
  "wdaStartupRetryInterval",
];

/**
 * How long a new session's WebDriverAgent may take to start, set by afk on every
 * session whatever its Mac's agent sets (AFK-8181): two tries of 20 s, 2 s apart,
 * so one that can't start gets Appium's own error inside `APPIUM_HOLD_MS`.
 * WebDriverAgent started in 3.6 to 14.8 s once prebuilt (AFK-4056).
 */
export const WDA_START = { "appium:wdaLaunchTimeout": 20_000, "appium:wdaStartupRetries": 2, "appium:wdaStartupRetryInterval": 2_000 };

function unpin(caps: unknown): unknown {
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return caps;
  return Object.fromEntries(Object.entries(caps as Record<string, unknown>).filter(([k]) => !PINNED.includes(k.replace(/^appium:/, ""))));
}

/** A new session's body with the lease's own capabilities left to the lease, and WebDriverAgent's start afk's. */
export function newSessionBody(body: unknown): unknown {
  if (!body || typeof body !== "object") return body;
  const b = { ...(body as Record<string, unknown>) };
  if (b.capabilities && typeof b.capabilities === "object") {
    const c = { ...(b.capabilities as Record<string, unknown>) };
    c.alwaysMatch = { ...((unpin(c.alwaysMatch) as Record<string, unknown> | undefined) ?? {}), ...WDA_START };
    if (Array.isArray(c.firstMatch)) c.firstMatch = c.firstMatch.map(unpin);
    b.capabilities = c;
  }
  if (b.desiredCapabilities) b.desiredCapabilities = { ...(unpin(b.desiredCapabilities) as Record<string, unknown>), ...WDA_START };
  return b;
}

/**
 * How long afk waits on a lease's Appium for one command (AFK-8181): under the
 * hub's machines door's 60 s and integration's 70 s, so a command still running
 * gets afk's WebDriver error, never a door's 504.
 */
export const APPIUM_HOLD_MS = 50_000;

type Answer = { status: number; headers: Record<string, string>; body: Buffer };

/** afk's WebDriver error for a command its lease's Appium hasn't answered in time. */
function stillRunning(method: string, path: string, holdMs: number): Answer {
  const message = `the lease's Appium did not answer ${method} ${path} within ${Math.round(holdMs / 1000)} s; it may still be running it, so whether it happened is unknown`;
  return { status: 500, headers: { "content-type": "application/json; charset=utf-8" }, body: Buffer.from(JSON.stringify({ value: { error: "timeout", message, stacktrace: "" } })) };
}

/** The session id a new session's answer names, in W3C's shape or the older one. */
export function sessionIdOf(body: Buffer): string | null {
  try {
    const said = JSON.parse(body.toString("utf8")) as { sessionId?: unknown; value?: { sessionId?: unknown } };
    const id = said.value?.sessionId ?? said.sessionId;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

const g = globalThis as unknown as { __afkAppiumAgent?: Agent };
const keepAlive = (g.__afkAppiumAgent ??= new Agent({ keepAlive: true, maxSockets: 8 }));

const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "host", "authorization", "content-length", "upgrade", "proxy-authorization", "te", "trailer"]);

/**
 * Pass one request to a lease's Appium through its socket, and its answer back,
 * or afk's WebDriver error past `holdMs` (AFK-8181). A new session Appium makes
 * after that error has answered is deleted once Appium names it, so no session
 * the client never heard of holds the lease's device.
 */
export async function proxyAppium(
  socket: string,
  req: { method: string; path: string; headers: Headers; body: Buffer | null },
  holdMs = APPIUM_HOLD_MS,
): Promise<Answer> {
  const newSession = req.method === "POST" && /^\/session\/?$/.test(req.path);
  const answered = send(socket, req, newSession);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, holdMs))));
  const said = await Promise.race([answered, late]).finally(() => clearTimeout(timer));
  if (said) return said;
  answered.then(
    (made) => {
      const id = newSession && made.status === 200 ? sessionIdOf(made.body) : null;
      if (id) send(socket, { method: "DELETE", path: `/session/${encodeURIComponent(id)}`, headers: new Headers(), body: null }, false).catch(() => {});
    },
    () => {},
  );
  return stillRunning(req.method, req.path, holdMs);
}

function send(socket: string, req: { method: string; path: string; headers: Headers; body: Buffer | null }, newSession: boolean): Promise<Answer> {
  let body = req.body;
  if (newSession && body?.length) {
    try {
      body = Buffer.from(JSON.stringify(newSessionBody(JSON.parse(body.toString("utf8")))));
    } catch {
      // Not JSON: Appium will say so.
    }
  }
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    if (!HOP.has(k.toLowerCase())) headers[k] = v;
  });
  if (body) headers["content-length"] = String(body.length);
  return new Promise((resolve, reject) => {
    const out = request({ socketPath: socket, agent: keepAlive, method: req.method, path: req.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => {
        const back: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && !HOP.has(k)) back[k] = Array.isArray(v) ? v.join(", ") : v;
        resolve({ status: res.statusCode ?? 502, headers: back, body: Buffer.concat(chunks) });
      });
      res.on("error", reject);
    });
    out.on("error", reject);
    out.end(body ?? undefined);
  });
}
