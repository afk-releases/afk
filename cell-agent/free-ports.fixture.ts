import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * Ports nothing listens on now, as many as asked, each a different one: every probe holds its port until all are
 * read, since two picks that each close first can return the same port (AFK-10355).
 */
export async function freePorts(count: number): Promise<number[]> {
  const probes = Array.from({ length: count }, () => createServer());
  const ports: number[] = [];
  for (const s of probes) {
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    ports.push((s.address() as AddressInfo).port);
  }
  await Promise.all(probes.map((s) => new Promise<void>((r) => s.close(() => r()))));
  return ports;
}

/**
 * A port where a connect is refused, and stays so until its caller listens there (AFK-11435): `host` is ::1,
 * which a fenced run's NO_PROXY names, while the probe that picked the port keeps listening on 127.0.0.1, so no
 * other process can take the port as its own listen(0) on 127.0.0.1 or on every address, nor as an outbound
 * connect's own, as one can a port a probe's close() frees. `close` frees it. It is for a case whose own server
 * listens on the port later, as kube-retry's does; any other takes `refusedLoopbackPort`, at 127.0.0.1 (AFK-11448).
 */
export async function refusedPort(): Promise<{ host: string; port: number; close: () => Promise<void> }> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  return {
    host: "::1",
    port: (probe.address() as AddressInfo).port,
    close: () => new Promise<void>((r) => probe.close(() => r())),
  };
}

/**
 * A port on 127.0.0.1 where a connect is refused for as long as the caller holds it (AFK-11448), for a case whose code
 * dials 127.0.0.1 itself, or reaches [::1] through a client that sends it to the env proxy, as Node's fetch does under
 * NODE_USE_ENV_PROXY. The port is the local end of a connection this holds to a listener of its own, made with no
 * localAddress or localPort, so the socket holding it carries no SO_REUSEADDR (libuv's bind sets it, as a listener's
 * accepted sockets inherit it from the listener). Nothing listens there, so a connect is refused, at 127.0.0.1 and at
 * localhost only, while no listen on the port, at 127.0.0.1 or on every address, can bind it, nor a listen(0) be
 * handed it, as one can a port a probe's close() frees. Beside it a listener on 127.0.0.2 at the port takes it out of
 * connect()'s own pick, which would otherwise hand it to a later connect, one to the port itself included, which then
 * connects to itself. It holds on Linux alone: macOS lets a SO_REUSEADDR listen share a port a connection holds, and
 * answers no 127.0.0.2. `close` frees the port. A case whose own server listens on the port later takes `refusedPort`.
 *
 * connect()'s pick can hand out a port another connection, to another peer, still holds, a TIME-WAIT left by any
 * process's close included, which goes on refusing a listen there for a minute once `close` lets go (AFK-11721). So a
 * port `holders` reads any socket on but this one's own two is held while another is picked, 20 tries at most;
 * `holders` reads /proc/net/tcp and tcp6, and where they can't be read the first pick stands. The cap is there so a
 * case fails in words, naming the holders, where the ephemeral range is full of shared ports, rather than looping
 * and holding ever more sockets. 20 follows from the share of picks found shared: 3.4% unforced in a Do's pod and
 * about 25% under a forced load of TIME-WAITs, so 20 in a row (0.25^20, under 1e-12) comes only where the range is
 * as good as full, and the most it holds at once is 20 picks' three sockets each.
 */
export async function refusedLoopbackPort(
  holders: (port: number) => string[] | undefined = procHolders,
): Promise<{ host: string; port: number; close: () => Promise<void> }> {
  const shared: (() => Promise<void>)[] = [];
  try {
    for (let tries = 1; ; tries++) {
      const held = await holdLoopbackPort();
      const on = holders(held.port);
      if (!on || on.length <= 2) return { host: "127.0.0.1", ...held };
      shared.push(held.close);
      if (tries === 20) throw new Error(`each of ${tries} ports connect() picked was shared; the last, ${held.port}, by:\n${on.join("\n")}`);
    }
  } finally {
    await Promise.all(shared.map((close) => close()));
  }
}

async function holdLoopbackPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const accepted = new Promise<Socket>((r) => server.once("connection", r));
  const held = connect((server.address() as AddressInfo).port, "127.0.0.1");
  await new Promise<void>((r, j) => held.once("connect", () => r()).once("error", j));
  const far = await accepted;
  const port = held.localPort!;
  const beside = createServer();
  await new Promise<void>((r, j) => beside.once("error", j).listen(port, "127.0.0.2", () => r()));
  return {
    port,
    // The listener's end closes first, so the wait after a close falls on its port, not this one, which a listen can then take.
    close: async () => {
      const gone = new Promise<void>((r) => held.once("close", () => r()));
      far.end();
      await gone;
      await Promise.all([server, beside].map((s) => new Promise<void>((r) => s.close(() => r()))));
    },
  };
}

/** Each socket /proc/net/tcp and tcp6 list on local port `port`, as its line there, or undefined where neither can be read. */
function procHolders(port: number): string[] | undefined {
  const lines = ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((f) => {
    try {
      return readFileSync(f, "utf8").split("\n").slice(1);
    } catch {
      return [];
    }
  });
  if (!lines.length) return undefined;
  const at = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return lines.filter((l) => l.trim().split(/\s+/)[1]?.endsWith(at));
}

/**
 * What a start throws where its child exited on its own bind failure on one of the ports it was given, once it has
 * stopped all it started: `said` is what the child printed.
 */
export class PortTaken extends Error {
  constructor(readonly said: string) {
    super("a picked port was taken before its server bound it");
  }
}

/**
 * `start` run on `count` ports picked for it, and what it answers. A port a probe's close() frees is free to every
 * process until the child binds it, so another can take it first (AFK-10378): only a start that throws `PortTaken`
 * is run again, on ports picked afresh, five tries at most (AFK-10355's bound). Any other throw, and the last try's
 * `PortTaken`, fails at once with what the child printed.
 */
export async function onFreePorts<T>(count: number, start: (ports: number[]) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await start(await freePorts(count));
    } catch (e) {
      if (!(e instanceof PortTaken)) throw e;
      if (tries === 5) throw new Error(`a picked port was taken on each of ${tries} tries; the last child printed:\n${e.said}`);
    }
  }
}

/**
 * A `listen` callback, as source for a child's script, printing the port its server bound: a server given port 0
 * and this says the port `portPrinted` reads.
 */
export const PRINTS_PORT = "function () { console.log(`listening on ${this.address().port}`); }";

/**
 * The port a child bound on its own, port 0, read from the first line of its output matching `line`, whose first
 * group is the port (AFK-10378): the OS hands it out at the bind, so nothing can take it in between. A child that
 * ends first, or prints none within `ms`, fails with what it printed.
 */
export function portPrinted(child: ChildProcess, line = /listening on (\d+)/, ms = 10_000): Promise<number> {
  return new Promise((resolve, reject) => {
    let said = "";
    const done = (e?: Error, port?: number) => {
      clearTimeout(timer);
      child.stdout?.off("data", hear);
      child.stderr?.off("data", hear);
      child.off("close", closed);
      if (e) reject(e);
      else resolve(port!);
    };
    const hear = (b: Buffer) => {
      said += b.toString();
      const m = line.exec(said);
      if (m) done(undefined, Number(m[1]));
    };
    const closed = () => done(new Error(`the child ended, exit ${child.exitCode ?? child.signalCode}, before it printed its port:\n${said}`));
    const timer = setTimeout(() => done(new Error(`the child printed no port in ${ms / 1000} s:\n${said}`)), ms);
    child.stdout?.on("data", hear);
    child.stderr?.on("data", hear);
    child.once("close", closed);
  });
}
