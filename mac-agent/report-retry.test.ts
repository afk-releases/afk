import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * A Mac's answer to a task, or a lease's report, that fails on the way
 * (AFK-6104): sent again through the agent's one hold on reports until afk
 * takes it, and never reported as the task's own error. afk here is a real
 * HTTP server answering each report as a test scripts it.
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-mac-report-")));
process.env.AFK_HOME = path.join(root, "agent-home");
process.env.AFK_MAC_REPORT_BACKOFF_MS = "10";
const { Agent } = await import("./agent.mts");

let afk: Server;
let script: number[] = [];
const bodies: Record<string, unknown>[] = [];

beforeAll(async () => {
  afk = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      bodies.push(body);
      const status = script.shift() ?? 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { ok: true, ...(body.jobId ? { state: body.state } : {}) } : { error: status === 503 ? "upstream connect error or disconnect/reset before headers" : "that task was not asked of this Mac" }));
    });
  });
  await new Promise<void>((r) => afk.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  afk.close();
  rmSync(root, { recursive: true, force: true });
});

function agent() {
  const a = new Agent({ coordinator: `http://127.0.0.1:${(afk.address() as AddressInfo).port}`, token: "afkmac.test" }, fileURLToPath(new URL("./agent.mts", import.meta.url)));
  vi.spyOn(a, "task").mockResolvedValue({ printed: true } as never);
  return a;
}

describe("a Mac's answer to a task that fails on the way (AFK-6104)", () => {
  it("goes again after one 503 from the door, and afk gets the task's own result, never the 503", async () => {
    bodies.length = 0;
    script = [503];
    const a = agent();
    await a.handle({ type: "task", taskId: "t-503", action: "print", args: {} } as never);
    expect(bodies).toEqual([
      { taskId: "t-503", ok: true, result: { printed: true } },
      { taskId: "t-503", ok: true, result: { printed: true } },
    ]);
    expect(a.tasks.has("t-503")).toBe(false);
  });

  it("sends one short failure naming afk's refusal of a result", async () => {
    bodies.length = 0;
    script = [403, 403];
    await agent().handle({ type: "task", taskId: "t-403", action: "print", args: {} } as never);
    expect(bodies.map((b) => [b.ok, b.error])).toEqual([
      [true, undefined],
      [false, "afk refused this print's result: /api/macs/agent/report: 403 that task was not asked of this Mac"],
    ]);
  });

  it("sends a lease's report again after a 503, where it once gave up", async () => {
    bodies.length = 0;
    script = [503];
    const a = agent();
    a.jobs.set("j-lease", { kind: "simulator", slot: 0, user: null, stop: async () => {} } as never);
    expect(await a.reportLeased("j-lease", { udid: "U" })).toBe(true);
    expect(bodies.map((b) => b.state)).toEqual(["leased", "leased"]);
  });

  it("gives a lease's report up on a refusal, as before", async () => {
    script = [409];
    const a = agent();
    a.jobs.set("j-gone", { kind: "simulator", slot: 0, user: null, stop: async () => {} } as never);
    await expect(a.reportLeased("j-gone", { udid: "U" })).rejects.toThrow("409");
  });
});
