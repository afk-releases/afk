import { describe, expect, it } from "vitest";
import { POST as helloRoute } from "@/app/api/macs/agent/hello/route";
import { heldTasks } from "../dial-out/mailbox";
import { join } from "./joining";
import { mintJoinCode } from "./tokens";
import { poll, reportJob, submit } from "./coordinator";
import { readNetwork, type BuildSpec, type MacReport } from "./types";

/**
 * A Mac's hello and poll read every item they list (AFK-8995): the body's own
 * bound holds how many, and an item cut from a list would never be answered,
 * so the Mac would keep its files, its lease user, or a task afk judged lost.
 */

const BUILD: BuildSpec = { repo: { slug: "shop", name: "shop", remotePath: "/git/shop/shop.git" }, ref: "main" };

const report = (over: Partial<MacReport> = {}) => ({
  name: "Mac mini",
  model: "M4 · 32 GB",
  memoryGb: 32,
  host: "10.0.0.2",
  buildSlots: 1,
  simSlots: 1,
  xcodes: [{ version: "26.3" }],
  runtimes: [{ platform: "iOS", version: "26.2" }],
  deviceTypes: ["iPhone 17"],
  devices: [],
  network: [],
  roles: ["vm", "simulator", "device", "peripheral"],
  // A Mac that runs builds as lease users, so one placed here runs (AFK-9550).
  leaseUsers: true,
  unready: null,
  ...over,
});

const say = (token: string, body: Record<string, unknown>) =>
  helloRoute(new Request("http://afk.test/api/macs/agent/hello", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));

describe("a Mac's hello, read whole (AFK-8995)", () => {
  it("answers a kept build past the 5,000th as unnamed, so the Mac removes its files", async () => {
    const { macId, token } = await join(mintJoinCode().code);
    expect((await say(token, { version: "test", ...report() })).status).toBe(200);
    // A delivery's build, which no session can name once it ends.
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    await poll(macId, 0);
    await reportJob(macId, { jobId: job.id, state: "done", result: { app: "/x/A.app" } });
    const others = Array.from({ length: 6000 }, (_, i) => `5f0e2c1a-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const res = await say(token, { version: "test", ...report(), running: [], kept: [...others, job.id] });
    expect(res.status).toBe(200);
    expect((await res.json()).unnamed).toEqual([job.id]);
  });

  it("answers a lease session past the 1,000th that can never come back as gone, so the Mac deletes its user", async () => {
    const { token } = await join(mintJoinCode().code);
    const sessions = Array.from({ length: 1200 }, (_, i) => ({ sessionId: `0a0e2c1a-0000-4000-8000-${String(i).padStart(12, "0")}`, usedAt: 0 }));
    const res = await say(token, { version: "test", ...report(), leaseSessions: sessions });
    expect(res.status).toBe(200);
    const { gone } = await res.json();
    expect(gone).toHaveLength(1200);
    expect(gone).toContain(sessions[1199].sessionId);
  });

  it("keeps every printer a Mac reports past the 100th, and every task its agent holds past the 1,000th", () => {
    const printers = Array.from({ length: 150 }, (_, i) => ({ kind: "printer", name: `Printer ${i}`, host: `10.1.0.${i}`, port: 9100 }));
    const read = readNetwork(printers);
    expect(read).toHaveLength(150);
    expect(read.at(-1)).toEqual({ kind: "printer", name: "Printer 149", host: "10.1.0.149", port: 9100 });
    const tasks = Array.from({ length: 1500 }, (_, i) => `task-${i}`);
    expect(heldTasks(tasks)).toEqual(tasks);
  });
});
