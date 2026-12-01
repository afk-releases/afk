import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { liveCounter, onNudge } from "./live";
import { ENV_DOOR_PATH } from "./mac-service/env-door-path";
import { streamScreen } from "./screens";
import { SERVER_KEEP_ALIVE_MS } from "./door-idle";
import { arrived } from "./door-traffic";
import { onHub } from "./hub";
import { ID_TOKEN_HEADER } from "./id-token";
import { admitted, RETRY_AFTER_S } from "./leader-gate";
import { ownIdToken } from "./own-sign-in";
import { configuredUser, hubSidePortOpens, personIdOf, personOf, whoIs } from "./sign-in";
import { isRunnerChannel, runnerChannelOf, runnerChannelRequest, runnerPipeSession, type RunnerChannel } from "./runner-pipes";
import { adminAll, may, type Sight } from "./sight";
import { log } from "./log";
import { ptyServer, setPtyServer, type PtyServer, type Ticket } from "./pty-state";
export { ptyPort, ptyServer } from "./pty-state";

/**
 * afk's side port: a websocket server of its own, beside the Next app rather
 * than inside it (ADR 0031).
 *
 * **Why a second port at all.** Next's route handlers never see an upgrade,
 * and the usual answer — a custom `server.js` — cannot be combined with
 * `output: "standalone"`, which is what a release runs. So the websocket
 * lives on its own listener, started from `instrumentation.ts`, in the same
 * process as the HTTP routes that open shells in shell pods.
 *
 * **Why loopback.** A terminal is the whole machine. This binds `127.0.0.1`
 * and nothing else; remote reach is Tailscale Serve's job, which terminates
 * TLS on the tailnet and proxies here. On a hub it binds the pod's address,
 * which only the door's Envoy pods reach (the chart's NetworkPolicy), and a
 * shell there is the person's own shell pod's, not this container's
 * (AFK-1124, ADR 0083).
 *
 * **Why a ticket and an Origin check.** Websockets are not subject to CORS —
 * *any* page open in a browser on this Mac may connect to a loopback port and
 * would otherwise get a shell. Two things close that, and both are needed:
 *  - the connection must carry a ticket, which is minted only by
 *    `POST /api/terminal/ticket`. A foreign page can send that POST, but the
 *    same-origin policy stops it reading the response, so it never holds one.
 *    The route must therefore send no CORS headers — it does not.
 *  - the upgrade's `Origin` must equal the origin the ticket was minted for.
 *    Verified 2026-09-18 to survive Tailscale Serve, which forwards it intact.
 *
 * A ticket is single-use and lives 30 seconds, so one leaked out of a log is
 * already spent.
 *
 * **Why a sign-in check as well** (AFK-651). The ticket proves the page
 * reached afk's own HTTP side, which the sign-in gate (`src/proxy.ts`)
 * already guards; the upgrade asks the same `whoIs` again, so the side port
 * never relies on a ticket alone to tell afk's user from anyone else on the
 * tailnet. Serve proxies the upgrade with the same identity headers.
 *
 * **Why routing by path.** Three channels share the one listener and the one
 * Serve mapping: `/pty/<shell id>` is a shell, `/live` is the "something
 * changed" nudge every view refetches on (AFK-274, ADR 0032), and
 * `/screen/<session id>/<page id>` is one page of a session's browser,
 * streamed while someone is watching it (AFK-613, `screens.ts`). Serve is
 * mounted at `/ws` over the whole port and *strips* the mount, so the browser
 * asks for `/ws/pty/<id>` remotely and `/pty/<id>` locally and this server
 * sees `/pty/<id>` either way.
 */

/**
 * The port in production, where the Serve mapping has to point at a number
 * that does not move. Everything else — your worktree, a peer's dev server,
 * the suite — takes an ephemeral one, so two dev servers never fight over it.
 */
const PRODUCTION_PORT = 2352;

/** How long a minted ticket is good for. It is spent on first use anyway. */
const TICKET_MS = 30_000;

/**
 * Hand out a ticket for one connection from `origin`.
 *
 * The caller is the HTTP route, which has already been reached same-origin;
 * this only records which origin the upgrade must then come from.
 */
export function mintTicket(origin: string, sight?: Sight, person?: string | null): { ticket: string; port: number } {
  const server = ptyServer();
  if (!server || server.port === null) {
    throw new Error("the terminal's websocket server is not listening");
  }
  sweepTickets(server);
  const ticket = randomBytes(24).toString("base64url");
  server.tickets.set(ticket, { origin, expires: Date.now() + TICKET_MS, sight, person });
  return { ticket, port: server.port };
}

function sweepTickets(server: PtyServer): void {
  const now = Date.now();
  for (const [key, value] of server.tickets) {
    if (value.expires <= now) server.tickets.delete(key);
  }
}

/**
 * Spend a ticket. Single use: it is deleted whether or not the origin then
 * matches, so a guess at a ticket cannot be retried against other origins.
 */
export function spendTicket(server: PtyServer, ticket: string | null, origin: string | null): boolean {
  return takeTicket(server, ticket, origin) !== null;
}

/** Spend a ticket, as {@link spendTicket}, handing back what it was minted with; null where it doesn't hold. */
function takeTicket(server: PtyServer, ticket: string | null, origin: string | null): Ticket | null {
  if (!ticket) return null;
  const held = server.tickets.get(ticket);
  server.tickets.delete(ticket);
  if (!held) return null;
  if (held.expires <= Date.now()) return null;
  return held.origin === origin ? held : null;
}

/**
 * Whether the person a ticket was minted for may open this channel
 * (AFK-1039): a shell is an Admin at All clients', a session's screen is
 * for whoever reads its scope, and the live channel anyone's. A click op
 * driver's screen is its run's approver's alone while the run is live
 * (AFK-10221), whatever the sight, so `person` is the ticket's.
 */
export async function channelAllowed(channel: Channel, sight: Sight | undefined, person: string | null = null): Promise<boolean> {
  if (channel.kind === "screen") {
    const { screenRefusal } = await import("./click-op-screen");
    if (await screenRefusal(channel.sessionId, personIdOf(person))) return false;
  }
  if (!sight) return true;
  if (channel.kind === "pty") return adminAll(sight);
  if (channel.kind === "screen") {
    const { scopeOfSession } = await import("./scope-of");
    const scope = await scopeOfSession(channel.sessionId);
    return scope !== null && may(sight, "read", scope);
  }
  return channel.kind === "live";
}

/** What an upgrade is asking for: a shell, or the nudge channel. */
export type Channel =
  | { kind: "pty"; shellId: string }
  | { kind: "live" }
  | { kind: "screen"; sessionId: string; targetId: string }
  | { kind: "mac-stream"; viewerId: string }
  | { kind: "mac-forward"; forwardId: string; service: string; port: number }
  | { kind: "cell-door"; stream: string }
  | RunnerChannel;

/**
 * Which channel an upgrade is asking for, or null if the path is not ours.
 *
 * Tolerant of the Serve mount being stripped from in front of it, which is
 * what actually happens on the tailnet: the browser asks for `/ws/pty/<id>`,
 * Serve removes `/ws`, and this sees `/pty/<id>` — the same thing a browser
 * on this Mac asks for directly.
 */
export function channelFromPath(url: string | undefined): Channel | null {
  const path = (url ?? "").split("?")[0];
  const segments = path.split("/").filter(Boolean);
  if (segments.length === 1 && segments[0] === "live") return { kind: "live" };
  if (segments.length === 2 && segments[0] === "mac-stream") return { kind: "mac-stream", viewerId: segments[1] };
  if (segments.length === 4 && segments[0] === "mac-forward" && /^\d+$/.test(segments[3])) {
    return { kind: "mac-forward", forwardId: segments[1], service: decodeURIComponent(segments[2]), port: Number(segments[3]) };
  }
  // A cell's agent piping a Do's environment's machines door back (AFK-1683), under its own agent routes.
  if (segments.length === 5 && `/${segments.slice(0, 4).join("/")}` === ENV_DOOR_PATH) return { kind: "cell-door", stream: segments[4] };
  // A session's pod piping one of its own (runner-pipes.ts).
  const runner = runnerChannelOf(segments);
  if (runner) return runner;
  if (segments.length === 3 && segments[0] === "screen") {
    return { kind: "screen", sessionId: segments[1], targetId: segments[2] };
  }
  if (segments.length !== 2 || segments[0] !== "pty") return null;
  return { kind: "pty", shellId: segments[1] };
}

/**
 * Start listening. Tried on its own and logged on failure, like each of the
 * clocks beside it: a platform whose terminal will not start should still
 * boot, answer its health check and say why.
 */
export function startPtyServer(): void {
  if (ptyServer()) return;
  const http = createServer((_req, res) => {
    // Nothing here answers plain HTTP. Saying so is friendlier than a socket
    // that accepts a request and then never replies.
    res.writeHead(426, { "content-type": "text/plain", connection: "close" });
    res.end("this port speaks websockets only\n");
  });
  // Past the door's idle timeout, so the door closes an idle connection first (AFK-5409).
  http.keepAliveTimeout = SERVER_KEEP_ALIVE_MS;
  const server: PtyServer = { http, port: null, tickets: new Map() };
  setPtyServer(server);

  http.on("upgrade", (req, socket, head) => {
    void handleUpgrade(server, req, socket, head);
  });
  http.on("error", (e) => {
    // Before it listens, no port will come: a ticket waiting on one answers at once (AFK-8254).
    if (server.port === null) server.failed = true;
    log.error("pty-server", "the terminal's websocket server failed", e);
  });

  const port = process.env.AFK_PTY_PORT
    ? Number(process.env.AFK_PTY_PORT)
    : process.env.NODE_ENV === "production"
      ? PRODUCTION_PORT
      : 0;
  // On a hub the door reaches it from its own pods: machines' channels on the
  // machines hostname (AFK-965), and people's on the board's (AFK-1124).
  http.listen(port, onHub() ? "0.0.0.0" : "127.0.0.1", () => {
    const address = http.address();
    server.port = typeof address === "object" && address ? address.port : null;
    log.info("pty-server", `terminals on 127.0.0.1:${server.port}`);
  });
  // Never a reason for this to hold the process up on its own.
  http.unref();
}

async function handleUpgrade(
  server: PtyServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  // What reaches this port, for a stopping leader's drain: an upgraded socket is a stream, never waited for (AFK-8527).
  arrived(() => true)();
  // A hub's standby listens here too, and holds an upgrade until it serves (AFK-8527).
  if (await admitted()) {
    socket.end(`HTTP/1.1 503 Service Unavailable\r\nRetry-After: ${RETRY_AFTER_S}\r\nConnection: close\r\n\r\n`);
    return;
  }
  const channel = channelFromPath(req.url);
  const hub = onHub();
  const verdict = await whoIs(
    { get: (name) => [req.headers[name] ?? []].flat().join(",") || (hub && name === ID_TOKEN_HEADER ? ownIdToken(req.headers) : null) },
    req.socket.remoteAddress ?? null,
    {
      // On a hub the door is the only way in, as for every other route.
      door: hub,
      user: configuredUser,
      // The Mac's person, as the proxy names them (AFK-1036): without it a
      // tailnet login names no one, and every upgrade through Serve is
      // refused (AFK-1200).
      macPerson: hub ? undefined : async () => await (await import("./people")).macPerson(),
      // A person on a hub, as the proxy reads one (AFK-1124): the ID token the
      // board's door forwarded on the upgrade, verified here too.
      idToken: hub
        ? async (token) => {
            const { idTokenConfig, verifyIdToken } = await import("./id-token");
            const config = idTokenConfig();
            return config ? verifyIdToken(token, config) : { ok: false, reason: "this hub names no identity provider" };
          }
        : undefined,
      signIn: hub ? async (signedIn) => await (await import("./hub-sign-in")).signInOnHub(signedIn) : undefined,
      runner: async (hash) => await (await import("./store/bound/sessions")).sessionWithRunnerToken(hash),
      // An environment's driver (AFK-1367), as the proxy takes one for pages: its live channel alone, below (AFK-5085).
      driver: hub ? async (token) => {
        const { driverOf, takesDriver } = await import("./gateway/environment-driver");
        return takesDriver() ? driverOf(token) : null;
      } : undefined,
      // A staging hub's driver reaches less (AFK-6584).
      staging: hub && (await import("./gateway/environment-driver")).isStagingHub(),
      mac: async (token) => await (await import("./mac-service/joining")).macInPool(token),
      cell: async (token) => await (await import("./cells/joining")).cellInPool(token),
      runnerInCell: async (sessionId, cellToken) => await (await import("./cells/runner-in-cell")).runnerInCell(sessionId, cellToken),
      ...(channel && isRunnerChannel(channel) ? { request: runnerChannelRequest(channel) } : {}),
      // A Mac's token is let in to its own channels alone (AFK-1138).
      // A driver is held to its board's routes by path (`driverReaches`), so the live channel names its own.
      ...(channel?.kind === "live" ? { request: { method: "GET", path: (req.url ?? "").split("?")[0] } } : {}),
      ...(channel?.kind === "mac-stream" || channel?.kind === "mac-forward" || channel?.kind === "cell-door" ? { request: { method: "GET", path: `/${(req.url ?? "").split("?")[0].split("/").filter(Boolean).join("/")}` } } : {}),
    },
  );
  if (!verdict.ok) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  if (channel && isRunnerChannel(channel)) {
    // A session's own simulator sockets (AFK-965), a page of its own browser
    // (AFK-963), a port of its own a Mac asked for (AFK-1157), or a person's
    // shell in its pod (AFK-964), piped from its pod: runner-pipes.ts says
    // whether the upgrade's runner token is that session's own.
    const sessionId = await runnerPipeSession(req.headers.authorization, channel);
    if (!sessionId) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const { WebSocketServer } = await import("ws");
    if (channel.kind === "runner-cdp") {
      const { acceptCdpPipe } = await import("./screens");
      new WebSocketServer({ noServer: true, perMessageDeflate: false }).handleUpgrade(req, socket, head, (ws) => {
        acceptCdpPipe(sessionId, channel.stream, ws);
      });
      return;
    }
    if (channel.kind === "runner-pty") {
      const { acceptShellPipe } = await import("./session-shells");
      new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => {
        acceptShellPipe(sessionId, channel.stream, ws);
      });
      return;
    }
    if (channel.kind === "runner-fwd") {
      const { acceptPodForward } = await import("./mac-service/forwards");
      new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => {
        acceptPodForward(sessionId, channel.stream, ws);
      });
      return;
    }
    const { acceptSimPipe } = await import("./simulators");
    new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => {
      void acceptSimPipe(sessionId, channel.socket, ws).catch(() => ws.close());
    });
    return;
  }
  if (channel?.kind === "cell-door") {
    // A cell's agent's pipe to a Do's environment's door (AFK-1683) or to a
    // Mac check's held service (AFK-3650): its own cell's token, for a
    // stream the hub asked of that cell. It speaks no websocket frames, so
    // the upgrade is answered here and its bytes are the Mac's connection's.
    if (verdict.who.kind !== "cell") {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const { acceptCellPipe } = await import("./mac-service/env-agent");
    acceptCellPipe(verdict.who.cellId, channel.stream, String(req.headers["sec-websocket-key"] ?? ""), socket, head);
    return;
  }
  if (channel?.kind === "mac-stream" || channel?.kind === "mac-forward") {
    // A Mac's agent sending a simulator's picture (AFK-646), or a connection
    // to a Mac check's service (AFK-910): no browser, so no ticket; its own
    // Mac's token says which Mac it is, whatever the gate made of the socket.
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
    const { macInPool } = await import("./mac-service/joining");
    const macId = bearer ? await macInPool(bearer) : null;
    if (!macId) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const { WebSocketServer } = await import("ws");
    if (channel.kind === "mac-forward") {
      const { acceptForward } = await import("./mac-service/forwards");
      new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => {
        void acceptForward(channel.forwardId, channel.service, channel.port, macId, ws);
      });
      return;
    }
    const { acceptMacStream } = await import("./mac-service/streams");
    new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => {
      if (!acceptMacStream(channel.viewerId, macId, ws)) ws.close();
    });
    return;
  }
  // A person's channels need a ticket from a page. On a hub (AFK-1124) the
  // door's board hostname routes `/ws` here for people and the board's
  // driver, and the upgrade must be the very one the ticket was minted for:
  // a ticket carried to another person's browser opens nothing. Which
  // channel each may open is sign-in.ts's `hubSidePortOpens` (AFK-5085).
  const ticket = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("t");
  const origin = req.headers.origin ?? null;
  const held = takeTicket(server, ticket, origin);
  const personId = hub && verdict.who.kind === "person" ? personIdOf(personOf(verdict.who)) : null;
  if (hub && (!held || !channel || !hubSidePortOpens(verdict.who, channel.kind, held.person))) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  if (!channel || !held || !(await channelAllowed(channel, held.sight, held.person ?? null))) {
    // No body and no detail: a page fishing for a shell learns only that it
    // did not get one.
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  const { WebSocketServer } = await import("ws");
  // One per upgrade rather than one for the server: `noServer` mode needs no
  // shared state, and the two channels want different options.
  const wss = new WebSocketServer({ noServer: true });
  if (channel.kind === "live") {
    wss.handleUpgrade(req, socket, head, (ws) => serveLive(ws));
    return;
  }
  if (channel.kind === "screen") {
    // A session's browser, for as long as this socket is open (AFK-613):
    // frames out, and input in while the user has control.
    const width = Number(new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("w"));
    wss.handleUpgrade(req, socket, head, (ws) => {
      void streamScreen(channel.sessionId, channel.targetId, width, ws);
    });
    return;
  }
  const id = channel.shellId;
  if (personId) {
    // A shell in a cell session's pod (AFK-964), which the hub holds.
    const sessionShells = await import("./session-shells");
    if (sessionShells.isSessionShell(personId, id)) {
      wss.handleUpgrade(req, socket, head, (ws) => sessionShells.attachSessionShell(personId, id, ws));
      return;
    }
    // A hub's shells are the person's own pod's (`shell-pods/`).
    const { attachTerminal } = await import("./shell-pods/shells");
    wss.handleUpgrade(req, socket, head, (ws) => void attachTerminal(personId, id, ws));
    return;
  }
  // Off a hub there are no shells (AFK-2282): a terminal is a hub's shell pods.
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.send(JSON.stringify({ type: "gone" }));
    ws.close();
  });
}

/**
 * How long the server waits before pinging a quiet live socket.
 *
 * The channel is silent by design — a board nobody is writing to sends
 * nothing for hours — and an idle websocket is exactly what a proxy in the
 * middle reaps. The ping costs two bytes and is answered by the browser
 * without any script running.
 */
const LIVE_PING_MS = 30_000;

/**
 * The nudge channel: the server says "something changed" and the browser
 * refetches whatever it is showing.
 *
 * One-way in practice. The browser sends nothing after connecting, and this
 * sends no data — a nudge names nothing it touched, for the reasons in
 * `live.ts`. The counter rides along for the console and for tests; nothing
 * branches on it.
 */
function serveLive(ws: import("ws").WebSocket): void {
  const send = (type: string, counter: number) => {
    try {
      ws.send(JSON.stringify({ type, counter }));
    } catch {
      // The socket died between the nudge and the write.
    }
  };
  // The browser has just fetched everything it shows, so this is a marker
  // rather than a nudge: it is what tells the page the channel is up and it
  // can drop to the slow fallback poll.
  send("ready", liveCounter());
  const stop = onNudge((counter) => send("changed", counter));
  const ping = setInterval(() => {
    try {
      ws.ping();
    } catch {
      // Same.
    }
  }, LIVE_PING_MS);
  ping.unref?.();
  const close = () => {
    stop();
    clearInterval(ping);
  };
  ws.on("close", close);
  ws.on("error", close);
}
