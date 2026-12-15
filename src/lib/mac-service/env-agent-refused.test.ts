import { describe, expect, it, vi } from "vitest";
import { getMacJob } from "../store/bound/macs";
import { createProduct, getProduct } from "../store/bound/products";
import { DOOR_CA_KEY, DOOR_KEY } from "../environment-report";
import { hello, poll, reportJob, stopJob, submit } from "./coordinator";
import { openEnvironmentAgent, refusedAgent } from "./env-agent";
import { join } from "./joining";
import { mintJoinCode } from "./tokens";
import type { EnvAgentSpec, MacReport } from "./types";

/*
 * A Do's copy that refuses its Mac agent (AFK-9659): the next `mac: true`
 * stops that job, so its host's build slot frees, and places a new one,
 * never twice and never over a job already being stopped. The copy is
 * deployed and reports its door here by stand-ins; the jobs are the store's.
 */

vi.mock("../store/bound/environments", async (real) => ({ ...(await real<object>()), getEnvironment: async () => ({ state: "deployed" }) }));
vi.mock("../environments/deploy", async (real) => ({ ...(await real<object>()), environmentReport: async () => ({ [DOOR_KEY]: "https://afk-machines.x.svc:8443", [DOOR_CA_KEY]: "-" }) }));
vi.mock("../environments/declared", async (real) => ({ ...(await real<object>()), environmentUrl: async (_p: unknown, env: string) => `https://${env}-afk.cell.example.org/` }));

const report: MacReport = {
  name: "VM host",
  model: "M4 Pro · 48 GB",
  memoryGb: 48,
  host: "203.0.113.7",
  local: false,
  agentVersion: "test",
  buildSlots: 2,
  simSlots: 2,
  xcodes: [{ version: "26.5", path: "tart:afk-xcode-26.5", selected: false }],
  runtimes: [],
  deviceTypes: [],
  devices: [],
  network: [],
  roles: ["vm", "simulator"],
  leaseUsers: true,
  unready: null,
};

/** The line a refused agent's `loop` logs at each poll, as `mac-refusal-words.test.ts` reads it from the agent itself. */
const REFUSED_LINE = "2026-11-23T17:38:02.112Z coordinator: /api/macs/agent/poll: 403 afk refused this request: that token is no Mac's in afk's pool.";
const JOINED = "▸ the agent do-copy serves\njoined https://afk-machines.x.svc:59344 as afk-mac:4df26e67\n2026-11-23T17:30:12.820Z joined as 4df26e67: 1 build and 1 simulator slots\n";

async function world(env: string) {
  const product = (await getProduct((await createProduct(`Env ${Math.random().toString(36).slice(2)}`)).id))!;
  const { macId } = await join(mintJoinCode().code);
  await hello(macId, report, []);
  const spec: EnvAgentSpec = { environment: { product: product.slug, name: env, host: `${env}-afk.cell.example.org`, door: "https://afk-machines.x.svc:8443", ca: "-" }, roles: ["vm", "simulator"], port: null };
  /** An agent job for `env`, running on the Mac, its log as given. */
  const running = async (log: string) => {
    const job = await submit({ kind: "agent", sessionId: "s-1", label: `Mac agent · ${env}`, needs: { mac: macId }, spec });
    await poll(macId, 0);
    await reportJob(macId, { jobId: job.id, log });
    return job;
  };
  return { product, macId, running };
}

describe("refusedAgent reads the newest line of the job's log (AFK-9659)", () => {
  it("is refused only where the newest line is the copy's refusal", () => {
    expect(refusedAgent({ log: `${JOINED}${REFUSED_LINE}\n${REFUSED_LINE}\n` })).toBe(true);
    // A refusal it got past, with lines after it, is no refusal.
    expect(refusedAgent({ log: `${REFUSED_LINE}\n2026-11-23T17:40:00.000Z joined as 4df26e67: 1 build and 1 simulator slots\n` })).toBe(false);
    expect(refusedAgent({ log: `${JOINED}2026-11-23T22:12:11.809Z coordinator: /api/macs/agent/poll: 502 \n` })).toBe(false);
    expect(refusedAgent({ log: null })).toBe(false);
  });
});

describe("a copy's refused Mac agent is replaced (AFK-9659)", () => {
  it("hands back a joined agent as it is", async () => {
    const env = "do-copy-9659aaa-0001";
    const { product, running } = await world(env);
    const joined = await running(JOINED);
    const again = await openEnvironmentAgent(product, env, "s-1");
    expect(again.id).toBe(joined.id);
    expect(again.replaced).toBeUndefined();
    expect((await getMacJob(joined.id))?.stopRequestedAt).toBeNull();
  });

  it("stops a refused agent and places a new one, once, however often it is asked", async () => {
    const env = "do-copy-9659aaa-0002";
    const { product, running } = await world(env);
    const refused = await running(`${JOINED}${REFUSED_LINE}\n${REFUSED_LINE}\n`);
    const fresh = await openEnvironmentAgent(product, env, "s-1");
    expect(fresh.id).not.toBe(refused.id);
    expect(fresh.kind).toBe("agent");
    expect(fresh.replaced).toEqual({ job: refused.id, why: expect.stringContaining("that token is no Mac's in afk's pool") });
    // Its Mac is told to stop it, which ends its VM and frees the build slot.
    const stopping = (await getMacJob(refused.id))!;
    expect(stopping.stopRequestedAt).toBeTruthy();
    // Asked again while the host still ends the old VM: the new one, and no third.
    const after = await openEnvironmentAgent(product, env, "s-1");
    expect(after.id).toBe(fresh.id);
    expect(after.replaced).toBeUndefined();
    expect((await getMacJob(refused.id))?.stopRequestedAt).toBe(stopping.stopRequestedAt);
  });

  it("never hands back, or stops again, a job whose stop is already asked", async () => {
    const env = "do-copy-9659aaa-0003";
    const { product, running } = await world(env);
    const going = await running(`${JOINED}${REFUSED_LINE}\n`);
    await stopJob(going.id);
    const asked = (await getMacJob(going.id))!.stopRequestedAt;
    const fresh = await openEnvironmentAgent(product, env, "s-1");
    expect(fresh.id).not.toBe(going.id);
    expect(fresh.replaced).toBeUndefined();
    expect((await getMacJob(going.id))?.stopRequestedAt).toBe(asked);
  });
});
