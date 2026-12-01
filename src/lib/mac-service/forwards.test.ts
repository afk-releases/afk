import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { refusedLoopbackPort } from "../../../cell-agent/free-ports.fixture.ts";

/**
 * Services beside a Mac check (AFK-910), end to end on real sockets: the
 * Mac's agent listening on its loopback, its websocket to afk's side port,
 * afk connecting it to the service's published port, and a client on the
 * Mac talking to the service through all of it.
 */
type Job = { kind?: string; macId: string | null; state: string; sessionId?: string | null; spec?: Record<string, unknown>; result?: Record<string, unknown> | null };
const jobs = vi.hoisted(() => ({ byId: new Map<string, Job>() }));
// Slow, as the store is: what the Mac says first must wait for it, not be lost.
vi.mock("../store/bound/macs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/macs")>()),
  getMacJob: async (id: string) => (await new Promise((r) => setTimeout(r, 200)), jobs.byId.get(id) ?? null),
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  listProducts: async () => [{ id: "p-afk", slug: "afk", clientId: "c-1", name: "afk" }],
}));
// A Do's environment's door (AFK-1683): its environment in a cell, and the cell's agent as the hub's ask reaches it,
// dialling afk's side port back with an upgrade it speaks no frames on, as cell-agent's envDoor does.
vi.mock("../environments/declared", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  environmentNames: (_p: unknown, env: string) => (env.startsWith("do-") ? { place: { kind: "cell", cellId: "cell-1" }, namespace: `cell-afk-${env}` } : null),
}));
const cell = vi.hoisted(() => ({ door: 0, side: 0, asked: [] as Record<string, unknown>[], refuse: null as string | null }));
vi.mock("../cells/ask", () => ({
  askCell: async (_cellId: string, task: { action: string; args: Record<string, unknown> }) => {
    cell.asked.push({ action: task.action, ...task.args });
    if (cell.refuse) throw new Error(cell.refuse);
    const { connect } = await import("node:net");
    const { request } = await import("node:http");
    const { ENV_DOOR_PATH } = await import("./env-door-path");
    const door = connect(cell.door, "127.0.0.1");
    await new Promise((r) => door.once("connect", r));
    const req = request(`http://127.0.0.1:${cell.side}/ws${ENV_DOOR_PATH}/${task.args.stream}`, {
      headers: { authorization: "Bearer afkcell.cell-1", connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": Buffer.from("the sample nonce").toString("base64") },
    });
    const [res, up, head] = await new Promise<[import("node:http").IncomingMessage, import("node:net").Socket, Buffer]>((r) => req.on("upgrade", (...a) => r(a)).end());
    cell.asked.push({ accept: res.headers["sec-websocket-accept"] });
    if (head.length) door.write(head);
    up.pipe(door);
    door.pipe(up);
    return { piped: "ns" };
  },
}));
// Which sessions' runners are pods' (AFK-1157), and whether afk is a hub.
const pods = vi.hoisted(() => ({ links: new Map<string, { pull: boolean; openForward: (stream: string, port: number) => Promise<{ error?: string }> }>(), hub: false }));
vi.mock("../runner-link", () => ({ liveLink: (id: string) => pods.links.get(id) }));
vi.mock("../hub", async (importOriginal) => ({ ...(await importOriginal<object>()), onHub: () => pods.hub }));

const { PodForwards } = await import("../pod-forwards");
const { acceptForward, acceptPodForward, bindForward, closeForward, forwardSpec, forwardTarget, openForward, reachOf, readReachPort } = await import("./forwards");
const { channelFromPath } = await import("../pty-server");
const { acceptCellPipe, environmentDoorOf, upgradeAccept, ENV_DOOR_PATH } = await import("./env-agent");
const { Agent, forwardEnv, expandEnv } = await import("../../../mac-agent/agent.mts");

/** A service that answers each line with it upper-cased. */
async function shoutingService(): Promise<number> {
  const srv = createServer((s) => s.on("data", (d) => s.write(d.toString().toUpperCase())));
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  onTestFinished(() => void srv.close());
  return (srv.address() as AddressInfo).port;
}

/**
 * afk's side port, as far as forwards go: the channel, then acceptForward
 * for the Mac it says, or acceptPodForward for a pod's pipe, behind a door
 * that strips `/ws` and a runner token that says the session.
 */
async function sidePort(macId: string, podSession = "s-1"): Promise<number> {
  const { WebSocketServer } = await import("ws");
  const http = createHttpServer();
  http.on("upgrade", (req, socket, head) => {
    const ch = channelFromPath(req.url?.replace(/^\/ws\//, "/"));
    if (ch?.kind === "runner-fwd") {
      if (req.headers.authorization !== `Bearer tok-${ch.sessionId}`) return socket.destroy();
      new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => void acceptPodForward(podSession === ch.sessionId ? ch.sessionId : "", ch.stream, ws));
      return;
    }
    if (ch?.kind === "cell-door") {
      const cellId = /^Bearer afkcell\.(.+)$/.exec(String(req.headers.authorization))?.[1];
      if (!cellId) return socket.destroy();
      acceptCellPipe(cellId, ch.stream, String(req.headers["sec-websocket-key"] ?? ""), socket, head);
      return;
    }
    if (ch?.kind !== "mac-forward") return socket.destroy();
    new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, (ws) => void acceptForward(ch.forwardId, ch.service, ch.port, macId, ws));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  onTestFinished(() => void http.close());
  return (http.address() as AddressInfo).port;
}

function say(sock: Socket, text: string): Promise<string> {
  const heard = once(sock, "data").then(([d]) => (d as Buffer).toString());
  sock.write(text);
  return heard;
}

describe("a forward to a Mac check's services (AFK-910)", () => {
  it("carries a connection on the Mac's loopback to the service, and closes with the job", async () => {
    const servicePort = await shoutingService();
    const targets = [{ service: "postgres", port: 5432, host: "127.0.0.1", hostPort: servicePort }];
    const id = openForward(targets);
    jobs.byId.set("job-1", { macId: "mac-1", state: "running" });
    bindForward(id, "job-1");
    const port = await sidePort("mac-1");

    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    agent.local = true;
    const opened = await agent.openForwards({ ...forwardSpec(id, targets), port }, () => {});
    onTestFinished(() => opened.close());
    expect(opened.listening).toEqual([{ service: "postgres", port: 5432, localPort: expect.any(Number) }]);
    const local = opened.listening[0].localPort;
    expect(local).not.toBe(5432);

    const client = connect({ host: "127.0.0.1", port: local });
    await once(client, "connect");
    // Said before afk's side is up, and still delivered.
    expect(await say(client, "hello")).toBe("HELLO");
    expect(await say(client, "again")).toBe("AGAIN");

    closeForward(id);
    await once(client, "close");
    opened.close();
  });

  it("lets through only the job's own Mac, while it runs, to a port it registered", async () => {
    const id = openForward([{ service: "db", port: 5432, host: "127.0.0.1", hostPort: 1 }]);
    const job = async () => ({ macId: "mac-1", state: "running" });
    expect(await forwardTarget(id, "db", 5432, "mac-1", job)).toBe("no such forward");
    bindForward(id, "job-2");
    expect(await forwardTarget(id, "db", 5432, "mac-1", job)).toMatchObject({ hostPort: 1 });
    expect(await forwardTarget(id, "db", 5432, "mac-2", job)).toBe("the forward's job is not running on this Mac");
    expect(await forwardTarget(id, "db", 5432, "mac-1", async () => ({ macId: "mac-1", state: "done" }))).toBe("the forward's job is not running on this Mac");
    expect(await forwardTarget(id, "db", 22, "mac-1", job)).toBe("the forward reaches no db:22");
    expect(await forwardTarget(id, "other", 5432, "mac-1", job)).toBe("the forward reaches no other:5432");
    closeForward(id);
    expect(await forwardTarget(id, "db", 5432, "mac-1", job)).toBe("no such forward");
  });

  it("names the side port's path, and tells the job its services as an image check's are told", () => {
    expect(channelFromPath("/mac-forward/f-1/postgres/5432")).toEqual({ kind: "mac-forward", forwardId: "f-1", service: "postgres", port: 5432 });
    expect(channelFromPath("/mac-forward/f-1/postgres/x")).toBeNull();
    const env = forwardEnv([
      { service: "postgres", port: 5432, localPort: 50001 },
      { service: "mail-pit", port: 1025, localPort: 50002 },
      { service: "mail-pit", port: 8025, localPort: 50003 },
    ]);
    expect(env).toEqual({
      POSTGRES_HOST: "127.0.0.1",
      POSTGRES_PORT: "50001",
      POSTGRES_PORT_5432: "50001",
      MAIL_PIT_HOST: "127.0.0.1",
      MAIL_PIT_PORT: "50002",
      MAIL_PIT_PORT_1025: "50002",
      MAIL_PIT_PORT_8025: "50003",
    });
    expect(expandEnv({ URL: "postgres://x@127.0.0.1:${POSTGRES_PORT}/db", KEEP: "${NOPE}", PLAIN: "a" }, env)).toEqual({
      URL: "postgres://x@127.0.0.1:50001/db",
      KEEP: "${NOPE}",
      PLAIN: "a",
    });
  });
});

describe("a session's job reaching the session's machine (AFK-896)", () => {
  it("lets a lease's Mac reach a port its session named, by the job, while it is up", async () => {
    const leased: Job = { macId: "mac-1", state: "leased", sessionId: "s-1", spec: {}, result: { udid: "u", reach: { "5180": 50111 } } };
    const job = async () => leased;
    expect(await forwardTarget("lease-1", "session", 5180, "mac-1", job)).toEqual({ service: "session", port: 5180, host: "127.0.0.1", hostPort: 5180, sessionId: "s-1" });
    expect(await forwardTarget("lease-1", "session", 22, "mac-1", job)).toBe("the job reaches no session:22: name it in reach");
    expect(await forwardTarget("lease-1", "session", 5180, "mac-2", job)).toBe("the forward's job is not running on this Mac");
    expect(await forwardTarget("lease-1", "session", 5180, "mac-1", async () => ({ ...leased, state: "released" }))).toBe("the forward's job is not running on this Mac");
    // A job with no session (a lander check's) reaches nothing this way.
    expect(await forwardTarget("lease-1", "session", 5180, "mac-1", async () => ({ ...leased, sessionId: null }))).toBe("no such forward");
    expect(await forwardTarget("nope", "session", 5180, "mac-1", async () => null)).toBe("no such forward");
    // Another service by a job's id is still only a registered forward.
    expect(await forwardTarget("lease-1", "postgres", 5432, "mac-1", job)).toBe("no such forward");
  });

  it("reads a test's reach from its spec and a lease's from what it was given", () => {
    expect(reachOf({ spec: { reach: [5190] }, result: null })).toEqual([5190]);
    expect(reachOf({ spec: {}, result: { reach: { "5180": null, "5181": 50001 } } })).toEqual([5180, 5181]);
    expect(reachOf({ spec: {} })).toEqual([]);
    expect(readReachPort(5180)).toBe(5180);
    expect(readReachPort("5180")).toBe(5180);
    for (const bad of [0, 70000, 1.5, "x", null]) expect(() => readReachPort(bad)).toThrow("is not a port");
  });

  it("carries a lease's connection from its Mac's loopback to the session's server through its pod, and closes with the lease", async () => {
    const servicePort = await shoutingService();
    jobs.byId.set("lease-0002", { macId: "mac-1", state: "leased", sessionId: "s-1", spec: {}, result: { reach: { [servicePort]: null } } });
    const port = await sidePort("mac-1");
    // Every session a Mac reaches is in a cell (AFK-2282): its runner dials the pipe back.
    const runner = new PodForwards(new URL(`http://127.0.0.1:${port}`), "s-1", "Bearer tok-s-1");
    pods.links.set("s-1", { pull: true, openForward: async (stream, p) => runner.pipe({ stream, port: p }) });
    onTestFinished(() => void pods.links.delete("s-1"));
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    agent.local = true;
    const held = { kind: "simulator", slot: 0, socket: "/nonexistent.sock", stop: async () => {} };
    held.stop = async () => {
      agent.jobs.delete("lease-0002");
      for (const r of (held as { reach?: Map<number, { close: () => void }> }).reach?.values() ?? []) r.close();
    };
    agent.jobs.set("lease-0002", held);

    const { localPort } = (await agent.reach({ jobId: "lease-0002", port: servicePort, sidePort: port })) as { localPort: number };
    expect(localPort).not.toBe(servicePort);
    // Asked again, the same listener.
    expect(await agent.reach({ jobId: "lease-0002", port: servicePort, sidePort: port })).toEqual({ localPort });
    await expect(agent.reach({ jobId: "lease-0009", port: servicePort, sidePort: port })).rejects.toThrow("no lease lease-0009 on this Mac");

    const client = connect({ host: "127.0.0.1", port: localPort });
    await once(client, "connect");
    expect(await say(client, "sync")).toBe("SYNC");

    await held.stop();
    await once(client, "close");
    // The listener went with the lease.
    const after = connect({ host: "127.0.0.1", port: localPort });
    const [err] = (await once(after, "error")) as [NodeJS.ErrnoException];
    expect(err.code).toBe("ECONNREFUSED");
  });

  it("refuses a lease's connection to a port its session never named", async () => {
    const servicePort = await shoutingService();
    jobs.byId.set("lease-0003", { macId: "mac-1", state: "leased", sessionId: "s-1", spec: {}, result: {} });
    const port = await sidePort("mac-1");
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    agent.local = true;
    agent.jobs.set("lease-0003", { kind: "simulator", slot: 0, socket: "/nonexistent.sock", stop: async () => {} });
    const { localPort } = (await agent.reach({ jobId: "lease-0003", port: servicePort, sidePort: port })) as { localPort: number };
    const client = connect({ host: "127.0.0.1", port: localPort });
    await once(client, "connect");
    client.write("hello");
    await once(client, "close");
  });
});

describe("a session's job reaching the session's pod (AFK-1157)", () => {
  /** A Mac's agent, holding one lease of `jobId`. */
  function macWith(jobId: string) {
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    agent.local = true;
    agent.jobs.set(jobId, { kind: "simulator", slot: 0, socket: "/nonexistent.sock", stop: async () => {} });
    onTestFinished(() => void agent.jobs.delete(jobId));
    return agent;
  }

  /** A session in a pod: its runner's PodForwards, which the hub asks through the inbox, dialling the side port with its own token. */
  function podSession(sessionId: string, side: number, asked: { stream: string; port: number }[] = []) {
    const runner = new PodForwards(new URL(`http://127.0.0.1:${side}`), sessionId, `Bearer tok-${sessionId}`);
    pods.links.set(sessionId, { pull: true, openForward: async (stream, port) => (asked.push({ stream, port }), runner.pipe({ stream, port })) });
    onTestFinished(() => void pods.links.delete(sessionId));
    return { runner, asked };
  }

  it("carries a lease's connection from its Mac through the pod's runner to the session's server in its pod", async () => {
    pods.hub = true;
    onTestFinished(() => void (pods.hub = false));
    const servicePort = await shoutingService();
    jobs.byId.set("lease-0101", { macId: "mac-1", state: "leased", sessionId: "s-1", spec: {}, result: { reach: { [servicePort]: null } } });
    const side = await sidePort("mac-1");
    const { asked, runner } = podSession("s-1", side);
    const agent = macWith("lease-0101");
    const { localPort } = (await agent.reach({ jobId: "lease-0101", port: servicePort, sidePort: side })) as { localPort: number };

    const client = connect({ host: "127.0.0.1", port: localPort });
    await once(client, "connect");
    // Said before the pod's pipe is up, and still delivered.
    expect(await say(client, "hello")).toBe("HELLO");
    expect(await say(client, "again")).toBe("AGAIN");
    // The runner was asked for the port the job's record names, and nothing else.
    expect(asked).toEqual([{ stream: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/), port: servicePort }]);
    expect(runner.open()).toBe(1);
    client.destroy();
    await expect.poll(() => runner.open()).toBe(0);
  });

  it("asks the pod for no port its session never named", async () => {
    const servicePort = await shoutingService();
    jobs.byId.set("lease-0102", { macId: "mac-1", state: "leased", sessionId: "s-1", spec: {}, result: {} });
    const side = await sidePort("mac-1");
    const { asked } = podSession("s-1", side);
    const { localPort } = (await macWith("lease-0102").reach({ jobId: "lease-0102", port: servicePort, sidePort: side })) as { localPort: number };
    const client = connect({ host: "127.0.0.1", port: localPort });
    await once(client, "connect");
    client.write("hello");
    await once(client, "close");
    expect(asked).toEqual([]);
  });

  it("reaches the pod of the lease's own session, never another's", async () => {
    const servicePort = await shoutingService();
    // The lease is session A's; session B's runner is a pod too.
    jobs.byId.set("lease-0103", { macId: "mac-1", state: "leased", sessionId: "s-a", spec: {}, result: { reach: { [servicePort]: null } } });
    const side = await sidePort("mac-1", "s-a");
    const a = podSession("s-a", side);
    const b = podSession("s-b", side);
    const { localPort } = (await macWith("lease-0103").reach({ jobId: "lease-0103", port: servicePort, sidePort: side })) as { localPort: number };
    const client = connect({ host: "127.0.0.1", port: localPort });
    await once(client, "connect");
    expect(await say(client, "mine")).toBe("MINE");
    client.destroy();
    expect(a.asked).toHaveLength(1);
    expect(b.asked).toEqual([]);
  });

  it("takes a pod's pipe only on a stream afk asked of that same session", async () => {
    const closes: number[] = [];
    const ws = { close: (code: number) => closes.push(code) } as never;
    expect(acceptPodForward("s-1", "AbCd_-0123456789", ws)).toBe(false);
    // Asked of s-1: a pipe naming that stream from s-2 is refused, and s-1's still arrives.
    let arrive: ((s: string) => void) | undefined;
    pods.links.set("s-1", { pull: true, openForward: async (stream) => (arrive?.(stream), {}) });
    onTestFinished(() => void pods.links.delete("s-1"));
    const streamOf = new Promise<string>((r) => (arrive = r));
    const { openPodForward } = await import("./forwards");
    const opened = openPodForward("s-1", 3000, 2_000);
    const stream = await streamOf;
    expect(acceptPodForward("s-2", stream, ws)).toBe(false);
    const mine = { close: () => {} } as never;
    expect(acceptPodForward("s-1", stream, mine)).toBe(true);
    expect(await opened).toBe(mine);
    expect(closes).toEqual([4404, 4404]);
  });

  it("on a hub, never reaches afk's own loopback for a session with no pod", async () => {
    pods.hub = true;
    onTestFinished(() => void (pods.hub = false));
    const servicePort = await shoutingService();
    jobs.byId.set("lease-0104", { macId: "mac-1", state: "leased", sessionId: "s-gone", spec: {}, result: { reach: { [servicePort]: null } } });
    const side = await sidePort("mac-1");
    const { localPort } = (await macWith("lease-0104").reach({ jobId: "lease-0104", port: servicePort, sidePort: side })) as { localPort: number };
    const client = connect({ host: "127.0.0.1", port: localPort });
    await once(client, "connect");
    const heard: string[] = [];
    client.on("data", (d) => heard.push(String(d)));
    client.write("hello");
    await once(client, "close");
    expect(heard).toEqual([]);
  });

  it("has the runner connect only to its pod's loopback, on a port afk names", async () => {
    const runner = new PodForwards(new URL("http://127.0.0.1:1"), "s-1", "Bearer tok-s-1");
    for (const port of [0, 65536, 1.5, "22" as unknown as number]) {
      expect(await runner.pipe({ stream: "AbCd_-0123456789", port })).toEqual({ error: "that is not a port" });
    }
    expect(await runner.pipe({ stream: "../x", port: 3000 })).toEqual({ error: "that is not a stream's name" });
    // A host in what it is handed is no part of the protocol: the pod's loopback is dialled whatever it says.
    const servicePort = await shoutingService();
    expect(await runner.pipe({ stream: "AbCd_-0123456789", port: servicePort, host: "10.255.255.1" } as never)).toEqual({});
    // Held for the case, where a port a closed server freed is any process's to take (AFK-11448).
    const { port: free, close } = await refusedLoopbackPort();
    onTestFinished(close);
    expect(await runner.pipe({ stream: "AbCd_-0123456780", port: free })).toEqual({ error: `nothing answers on port ${free} in the pod` });
  });
});

describe("a Do's environment's Mac agent reaching its environment's door (AFK-1683)", () => {
  const agentJob = (over: Partial<Job> = {}): Job => ({
    kind: "agent",
    macId: "mac-1",
    state: "running",
    spec: { environment: { product: "afk", name: "do-afk-1683", host: "do-afk-1683-afk.cell.example.org", door: "https://afk-machines.x.svc:8443", ca: "-" } },
    ...over,
  });

  it("carries a connection from the Mac through afk and the environment's cell to the door, said-early bytes and all", async () => {
    cell.door = await shoutingService();
    cell.side = await sidePort("mac-1");
    cell.refuse = null;
    jobs.byId.set("job-env-1", agentJob());
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    agent.local = true;
    const opened = await agent.openForwards({ id: "job-env-1", services: [{ name: "environment", ports: [8443] }], port: cell.side }, () => {});
    onTestFinished(() => opened.close());
    const client = connect({ host: "127.0.0.1", port: opened.listening[0].localPort });
    await once(client, "connect");
    expect(await say(client, "hello")).toBe("HELLO");
    expect(await say(client, "again")).toBe("AGAIN");
    // The cell was asked for the job's own environment's door, never an address, and its upgrade answered as a websocket's.
    expect(cell.asked).toContainEqual({ action: "env-door", clientId: "c-1", product: "afk", env: "do-afk-1683", virtual: true, stream: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/) });
    expect(cell.asked).toContainEqual({ accept: "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" });
    client.destroy();
  });

  it("picks the door only for an agent job running on the Mac that asks, on the door's port", async () => {
    jobs.byId.set("job-env-2", agentJob());
    expect(await environmentDoorOf("job-env-2", 8443, "mac-1")).toEqual({ cellId: "cell-1", clientId: "c-1", product: "afk", env: "do-afk-1683" });
    expect(await environmentDoorOf("job-env-2", 8443, "mac-2")).toBe("the forward's job is not running on this Mac");
    expect(await environmentDoorOf("job-env-2", 22, "mac-1")).toBe("the forward reaches no environment:22");
    jobs.byId.set("job-env-3", agentJob({ state: "done" }));
    expect(await environmentDoorOf("job-env-3", 8443, "mac-1")).toBe("the forward's job is not running on this Mac");
    jobs.byId.set("job-env-4", agentJob({ kind: "build" }));
    expect(await environmentDoorOf("job-env-4", 8443, "mac-1")).toBe("no such forward");
    expect(await environmentDoorOf("nobody", 8443, "mac-1")).toBe("no such forward");
  });

  it("closes the Mac's connection, saying why, where the cell refuses the pipe", async () => {
    cell.side = await sidePort("mac-1");
    cell.refuse = "no such task: env-door";
    jobs.byId.set("job-env-5", agentJob());
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(`ws://127.0.0.1:${cell.side}/ws/mac-forward/job-env-5/environment/8443`);
    const [code, reason] = (await once(ws, "close")) as [number, Buffer];
    expect(code).toBe(4005);
    expect(reason.toString()).toBe("no such task: env-door");
    cell.refuse = null;
  });

  it("takes a door pipe only on a stream it asked of that very cell, under a cell's own routes", async () => {
    const socket = { end: vi.fn() } as unknown as import("node:net").Socket;
    expect(acceptCellPipe("cell-1", "never-asked-for-this", Buffer.from("the sample nonce").toString("base64"), socket, Buffer.alloc(0))).toBe(false);
    expect((socket.end as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(/^HTTP\/1\.1 404/);
    // RFC 6455's own example: the key is the base64 of "the sample nonce".
    expect(upgradeAccept(Buffer.from("the sample nonce").toString("base64"))).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    expect(ENV_DOOR_PATH.startsWith("/api/cells/agent/")).toBe(true);
    expect(channelFromPath(`${ENV_DOOR_PATH}/abc_DEF-123`)).toEqual({ kind: "cell-door", stream: "abc_DEF-123" });
    expect(channelFromPath(`${ENV_DOOR_PATH}/abc/def`)).toBeNull();
  });
});

describe("a forward to a Mac check's services held in a cell (AFK-3650)", () => {
  const held = { cellId: "cell-1", clientId: "c-1", pod: "afk-check-abcdef12" };

  it("carries a connection from the Mac through afk and the cell's agent to the held pod, and closes with the forward", async () => {
    cell.door = await shoutingService();
    cell.side = await sidePort("mac-1");
    cell.refuse = null;
    const targets = [{ service: "web", port: 8080, host: held.pod, hostPort: 8080, cell: held }];
    const id = openForward(targets);
    jobs.byId.set("job-held-1", { macId: "mac-1", state: "running" });
    bindForward(id, "job-held-1");
    const agent = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    agent.local = true;
    const opened = await agent.openForwards({ ...forwardSpec(id, targets), port: cell.side }, () => {});
    onTestFinished(() => opened.close());
    // The Mac is told the service and its port, never the pod or its cell.
    expect(forwardSpec(id, targets)).toEqual({ id, services: [{ name: "web", ports: [8080] }] });
    const client = connect({ host: "127.0.0.1", port: opened.listening[0].localPort });
    await once(client, "connect");
    expect(await say(client, "hello")).toBe("HELLO");
    expect(await say(client, "again")).toBe("AGAIN");
    // The cell was asked for its own held pod's declared port, on a stream of the hub's.
    expect(cell.asked).toContainEqual({ action: "check-service", clientId: "c-1", name: held.pod, port: 8080, stream: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/) });
    closeForward(id);
    await once(client, "close");
  });

  it("asks the cell nothing for a port the check didn't declare", async () => {
    const id = openForward([{ service: "web", port: 8080, host: held.pod, hostPort: 8080, cell: held }]);
    jobs.byId.set("job-held-2", { macId: "mac-1", state: "running" });
    bindForward(id, "job-held-2");
    expect(await forwardTarget(id, "web", 22, "mac-1", async (j) => jobs.byId.get(j) ?? null)).toBe("the forward reaches no web:22");
    expect(await forwardTarget(id, "web", 8080, "mac-2", async (j) => jobs.byId.get(j) ?? null)).toBe("the forward's job is not running on this Mac");
    closeForward(id);
  });

  it("closes the Mac's connection, saying why, where the cell refuses the pipe", async () => {
    cell.side = await sidePort("mac-1");
    cell.refuse = "the held pod's services declare no port 8080";
    const id = openForward([{ service: "web", port: 8080, host: held.pod, hostPort: 8080, cell: held }]);
    jobs.byId.set("job-held-3", { macId: "mac-1", state: "running" });
    bindForward(id, "job-held-3");
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(`ws://127.0.0.1:${cell.side}/ws/mac-forward/${id}/web/8080`);
    const [code, reason] = (await once(ws, "close")) as [number, Buffer];
    expect(code).toBe(4005);
    expect(reason.toString()).toBe("web:8080 did not answer in its cell: the held pod's services declare no port 8080");
    cell.refuse = null;
    closeForward(id);
  });
});
