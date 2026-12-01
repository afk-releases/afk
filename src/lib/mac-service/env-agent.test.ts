import { describe, expect, it } from "vitest";
import { getMacJob } from "../store/bound/macs";
import { createProduct, getProduct } from "../store/bound/products";
import { tearDownOwn } from "../environments/own";
import { hello, poll, reportJob, submit } from "./coordinator";
import { openEnvironmentAgent } from "./env-agent";
import { join } from "./joining";
import { mintJoinCode } from "./tokens";
import type { EnvAgentSpec, MacReport } from "./types";

/*
 * A Do's own environment's Mac agent (AFK-1683) against the store: it is
 * asked for only once its environment is deployed, and it goes when the
 * environment does, its own and no other's.
 */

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

const spec = (product: string, name: string): EnvAgentSpec => ({
  environment: { product, name, host: `${name}-${product}.cell.example.org`, door: "https://afk-machines.x.svc:8443", ca: "-" },
  roles: ["vm", "simulator"],
  port: null,
});

describe("a Do's copy's Mac agent (AFK-1683)", () => {
  it("is refused until its environment is deployed", async () => {
    const product = (await getProduct((await createProduct(`Env ${Math.random().toString(36).slice(2)}`)).id))!;
    await expect(openEnvironmentAgent(product, "do-copy-1683abc-0001", "s-1")).rejects.toThrow(/do-copy-1683abc-0001 isn't deployed yet/);
  });

  it("goes with its environment: tearing it down stops that environment's agent alone", async () => {
    const product = (await getProduct((await createProduct(`Env ${Math.random().toString(36).slice(2)}`)).id))!;
    const { macId } = await join(mintJoinCode().code);
    await hello(macId, report, []);
    const mine = await submit({ kind: "agent", sessionId: null, label: "Mac agent", needs: { mac: macId }, spec: spec(product.slug, "do-afk-1683") });
    const other = await submit({ kind: "agent", sessionId: null, label: "Mac agent", needs: { mac: macId }, spec: spec(product.slug, "do-afk-9") });
    await poll(macId, 0);
    expect((await getMacJob(mine.id))?.state).toBe("running");
    // No environment row: nothing to remove, but its agent is stopped all the same.
    expect(await tearDownOwn(product, "AFK-1683")).toBe(false);
    expect((await getMacJob(mine.id))?.stopRequestedAt).toBeTruthy();
    expect((await getMacJob(other.id))?.stopRequestedAt).toBeNull();
    // Its Mac says the VM has gone, and the job reads cancelled.
    const [stop] = await poll(macId, 0);
    expect(stop).toEqual({ type: "stop", jobId: mine.id });
    await reportJob(macId, { jobId: mine.id, state: "cancelled" });
    expect((await getMacJob(mine.id))?.state).toBe("cancelled");
  });
});
