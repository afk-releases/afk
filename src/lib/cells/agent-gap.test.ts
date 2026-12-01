import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as helloRoute from "@/app/api/runner/[id]/hello/route";
import { createClient, updateClient } from "../store/bound/clients";
import { createProduct } from "../store/bound/products";
import { createSession, setSessionRunner } from "../store/bound/sessions";
import { hashToken, liveLink, PULL_SILENT_MS, setAdopter, splitOptions, wirePodHello, wireRunnerSilence, type RunnerLink } from "../runner-link";
import { ServerChannel, type Wire } from "../runner-channel";
import { HELLO_MS, PROTOCOL_HEADER, RUNNER_PROTOCOL, TOOLS_HEADER, type RunnerHello } from "../runner-protocol";
import { offerPodSockets } from "../simulators";
import { notePodPages } from "../screens";
import { log } from "../log";
import { hello, poll } from "./coordinator";
import { AGENT_GAP_MAX_MS, agentPolling, cellReads, gapLine, resetAgentGaps, runnerSilenceExcused } from "./agent-gap";
import type { CellReport } from "./types";

/**
 * A cell agent's gap (AFK-7770): a stand-in agent says hello and polls
 * through the coordinator as a cell's agent does, and a stand-in runner
 * pulls through that agent's forwarder, so while the agent is away nothing
 * of the runner reaches the hub. The hub holds the runner through the gap,
 * up to {@link AGENT_GAP_MAX_MS}, and calls one that really died dead once
 * the agent is back.
 */

// What `session-wire.ts` sets at boot.
wirePodHello({ offerSockets: offerPodSockets, notePages: notePodPages });
wireRunnerSilence(runnerSilenceExcused);

const PULLING: RunnerHello = { protocol: RUNNER_PROTOCOL, pid: process.pid, cliPid: null, port: 1, seq: 0, busy: true, pull: true };

const report = (name: string): CellReport => ({
  name,
  provider: "Azure AKS",
  cluster: "afk-test",
  poolType: "Standard_D2ps_v6",
  sessionBudget: 2,
  chartVersion: "0.1.0",
  agentVersion: "test",
  architectures: ["arm64"],
  environments: null,
});

/**
 * A cell, a session its client runs there, and the two stand-ins: the
 * agent's forwarder (`up`) carries the runner's hellos to the hub's route,
 * and refuses them while the agent is down, as a gone Service does.
 */
async function cellWithRunner(name: string, route: { POST: typeof helloRoute.POST } = helloRoute, linkOf: typeof liveLink = liveLink) {
  const cellId = randomUUID();
  await hello(cellId, report(name));
  const client = await createClient(`${name} ${cellId.slice(0, 4)}`);
  await updateClient(client.id, { cellId });
  const product = await createProduct(`${name} product ${cellId.slice(0, 8)}`, { clientId: client.id });
  const row = await createSession("product", product.id, "an agent gap check");
  const token = `tok-${cellId}`;
  await setSessionRunner(row.id, hashToken(token));
  setAdopter(async (_id, link) => {
    link.bind(splitOptions({}).callbacks);
    return true;
  });
  const agent = { polling: true, forwarding: true };
  const forwarder: Wire = {
    async request(method, path, body, headers = {}) {
      if (!agent.forwarding) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      const url = new URL(path, "http://hub");
      const req = new Request(url, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(RUNNER_PROTOCOL), ...headers },
        body: body as BodyInit,
      });
      const res = await route.POST(req, { params: Promise.resolve({ id: row.id }) });
      return { status: res.status, body: await res.text(), tools: res.headers.get(TOOLS_HEADER) ?? undefined };
    },
  };
  const channel = new ServerChannel(forwarder, row.id);
  await channel.hello(PULLING);
  const link = linkOf(row.id)!;
  expect(link).toBeDefined();
  links.push(link);
  return { cellId, sessionId: row.id, link, channel, agent };
}

const links: RunnerLink[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const link of links.splice(0)) await link.retire().catch(() => {});
});

/**
 * Time passing, a second at a time: the runner says hello every two seconds
 * while it lives and its agent forwards, the agent polls every five while it
 * polls, and the link's watcher looks each second. Each look waits out the
 * read of the session's cell it starts, as a real second does: under a loaded
 * suite PGlite's read could outlast a 90 s of fake time (AFK-7995).
 */
async function run(world: Awaited<ReturnType<typeof cellWithRunner>>, ms: number, runner = { alive: true }) {
  const { cellId, link, channel, agent } = world;
  const checkAlive = () => (link as unknown as { checkAlive(): void }).checkAlive();
  for (let t = 1_000; t <= ms; t += 1_000) {
    await vi.advanceTimersByTimeAsync(1_000);
    const now = Date.now();
    if (runner.alive && now % HELLO_MS < 1_000) await channel.hello(PULLING);
    if (agent.polling && now % 5_000 < 1_000) await poll(cellId, 0);
    checkAlive();
    await cellReads();
    if (link.died) return;
  }
}

describe("a cell agent's gap (AFK-7770)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.parse("2026-11-17T07:24:00Z") });
    resetAgentGaps();
  });

  it("holds a runner through a self-upgrade's gap just under the cap: the agent stops polling first, its forwarder 15 s later", async () => {
    const world = await cellWithRunner("Upgrade cell");
    const lines: string[] = [];
    vi.spyOn(log, "info").mockImplementation((_m, line) => void lines.push(String(line)));
    await run(world, 10_000);
    // Its helm upgrade done, the agent takes no more polls; SIGTERM's grace keeps its forwarder 15 s more.
    world.agent.polling = false;
    await run(world, 15_000);
    world.agent.forwarding = false;
    const gap = AGENT_GAP_MAX_MS - 30_000;
    await run(world, gap);
    expect(world.link.died).toBe(false);
    // The new agent: its forwarder and its hello, then its polls.
    world.agent.forwarding = true;
    await hello(world.cellId, report("Upgrade cell"));
    world.agent.polling = true;
    await run(world, PULL_SILENT_MS + 30_000);
    expect(world.link.died).toBe(false);
    await vi.waitFor(() => expect(lines.some((l) => l.includes("the agent in Upgrade cell was away") && l.includes("1 runner unheard meanwhile held"))).toBe(true));
  });

  it("holds a runner adopted through the hello route's own bundle, as every runner is across a hub install", async () => {
    // The route's copy of runner-link.ts, apart from the one session-wire.ts set (AFK-6040).
    vi.resetModules();
    const route = await import("@/app/api/runner/[id]/hello/route");
    const routeLinks = await import("../runner-link");
    const world = await cellWithRunner("Adopted cell", route, routeLinks.liveLink);
    expect(world.link).toBeInstanceOf(routeLinks.RunnerLink);
    await run(world, 10_000);
    world.agent.polling = false;
    world.agent.forwarding = false;
    await run(world, 3 * 60_000);
    expect(world.link.died).toBe(false);
    world.agent.forwarding = true;
    await hello(world.cellId, report("Adopted cell"));
    world.agent.polling = true;
    await run(world, 2 * PULL_SILENT_MS);
    expect(world.link.died).toBe(false);
  });

  it("holds a runner through a crash that takes the agent and its forwarder at once", async () => {
    const world = await cellWithRunner("Crash cell");
    await run(world, 10_000);
    world.agent.polling = false;
    world.agent.forwarding = false;
    await run(world, 4 * 60_000);
    expect(world.link.died).toBe(false);
    world.agent.forwarding = true;
    await hello(world.cellId, report("Crash cell"));
    world.agent.polling = true;
    await run(world, 2 * PULL_SILENT_MS);
    expect(world.link.died).toBe(false);
  });

  it("calls a runner dead once its silence passes the cap, the agent still away", async () => {
    const world = await cellWithRunner("Gone cell");
    await run(world, 10_000);
    const heard = Date.now();
    world.agent.polling = false;
    world.agent.forwarding = false;
    await run(world, AGENT_GAP_MAX_MS - 10_000);
    expect(world.link.died).toBe(false);
    await run(world, 20_000);
    expect(world.link.died).toBe(true);
    expect(Date.now() - heard).toBeGreaterThan(AGENT_GAP_MAX_MS);
    expect(Date.now() - heard).toBeLessThanOrEqual(AGENT_GAP_MAX_MS + 3_000);
  });

  it("calls a runner that died inside the gap dead within its 90 s of the agent's return", async () => {
    const world = await cellWithRunner("Died cell");
    await run(world, 10_000);
    world.agent.polling = false;
    world.agent.forwarding = false;
    await run(world, 2 * 60_000, { alive: false });
    expect(world.link.died).toBe(false);
    world.agent.forwarding = true;
    await hello(world.cellId, report("Died cell"));
    const back = Date.now();
    world.agent.polling = true;
    await run(world, PULL_SILENT_MS + 10_000, { alive: false });
    expect(world.link.died).toBe(true);
    expect(Date.now() - back).toBeGreaterThan(PULL_SILENT_MS);
    expect(Date.now() - back).toBeLessThanOrEqual(PULL_SILENT_MS + 3_000);
  });

  it("counts the agent heard throughout a poll the hub holds, so a runner silent meanwhile is dead at its 90 s", async () => {
    const world = await cellWithRunner("Held cell");
    await run(world, 10_000);
    const heard = Date.now();
    world.agent.polling = false;
    const ended = agentPolling(world.cellId);
    await run(world, PULL_SILENT_MS + 10_000, { alive: false });
    const lines: string[] = [];
    vi.spyOn(log, "info").mockImplementation((_m, line) => void lines.push(String(line)));
    ended();
    expect(world.link.died).toBe(true);
    // Its poll's end is no return from a gap.
    await Promise.resolve();
    expect(lines.filter((l) => l.includes("was away"))).toEqual([]);
    expect(Date.now() - heard).toBeLessThanOrEqual(PULL_SILENT_MS + 3_000);
  });

  it("calls a silent runner dead at its 90 s while its agent is heard", async () => {
    const world = await cellWithRunner("Steady cell");
    await run(world, 10_000);
    const heard = Date.now();
    await run(world, PULL_SILENT_MS + 10_000, { alive: false });
    expect(world.link.died).toBe(true);
    expect(Date.now() - heard).toBeLessThanOrEqual(PULL_SILENT_MS + 3_000);
  });
});

describe("what a cell agent's gap is said as", () => {
  it("says a gap with its cell, its ends and the runners it held", () => {
    expect(gapLine("Dev Squad's cell", Date.parse("2026-11-17T07:24:17Z"), Date.parse("2026-11-17T07:26:18Z"), 15)).toBe(
      "the agent in Dev Squad's cell was away from 2026-11-17T07:24:17.000Z to 2026-11-17T07:26:18.000Z (121 s): 15 runners unheard meanwhile held, not called dead",
    );
  });
});
