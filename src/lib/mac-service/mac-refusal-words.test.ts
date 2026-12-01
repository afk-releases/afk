import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The words a copy refuses its Mac agent with pass through three processes'
 * code before the hub reads them (AFK-9659): sign-in's reason for a token no
 * Mac in the pool holds, the proxy's 403 around it, and the line the agent's
 * `loop` logs from its `api()` error, which its VM streams into the job's
 * log. Here each is the real code: the proxy answers a refused Mac token, a
 * server hands that answer to a real agent, and `refusedAgent` reads the
 * line the agent logged.
 */

vi.mock("@/lib/store/bound/sessions", () => ({ sessionWithRunnerToken: async () => null }));
vi.mock("@/lib/people", () => ({ macPerson: async () => ({ id: "p-mac", name: "Avery Quinn" }) }));
// No Mac in this pool holds the token: its key was made again, or the Mac forgotten.
vi.mock("@/lib/mac-service/joining", () => ({ macInPool: async () => null }));

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-mac-refusal-")));
const home = process.env.AFK_HOME;
process.env.AFK_HOME = path.join(root, "agent-home");
const { proxy } = await import("../../proxy");
const { Agent } = await import("../../../mac-agent/agent.mts");
const { refusedAgent } = await import("./env-agent");

let board: Server;
let answer: { status: number; body: string; type: string } | null = null;

beforeAll(async () => {
  // The board's door: whatever the proxy answered, as it answered it.
  board = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(answer!.status, { "content-type": answer!.type });
      res.end(answer!.body);
    });
  });
  await new Promise<void>((r) => board.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  board.close();
  rmSync(root, { recursive: true, force: true });
  if (home === undefined) delete process.env.AFK_HOME;
  else process.env.AFK_HOME = home;
});

describe("a copy's refusal of its Mac agent, as the agent logs it (AFK-9659)", () => {
  it("reads as refused by refusedAgent", async () => {
    const res = await proxy(
      new NextRequest("http://127.0.0.1:2350/api/macs/agent/poll", {
        method: "POST",
        body: JSON.stringify({ tasks: [] }),
        headers: { host: "127.0.0.1:2350", "x-forwarded-for": "100.64.0.9", authorization: "Bearer afkmac.4df26e67-6760-439c-bf0a-70e4284c8d31.c2lnbmVk", "user-agent": "node" },
      }),
    );
    expect(res.status).toBe(403);
    answer = { status: res.status, body: await res.text(), type: res.headers.get("content-type") ?? "application/json" };

    const agent = new Agent({ coordinator: `http://127.0.0.1:${(board.address() as AddressInfo).port}`, token: "afkmac.4df26e67-6760-439c-bf0a-70e4284c8d31.c2lnbmVk" }, fileURLToPath(new URL("../../../mac-agent/agent.mts", import.meta.url)));
    // Joined before the copy's key changed: its next poll is what is refused.
    agent.macId = "4df26e67-6760-439c-bf0a-70e4284c8d31";
    vi.spyOn(agent, "recheck").mockResolvedValue();
    vi.spyOn(agent, "hello").mockResolvedValue();
    vi.spyOn(agent, "checkWda").mockReturnValue(null);
    const lines: string[] = [];
    const logged = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    try {
      void agent.loop();
      await vi.waitFor(() => expect(lines.some((l) => l.includes("coordinator:"))).toBe(true), { timeout: 5_000 });
      await agent.shutdown();
    } finally {
      logged.mockRestore();
    }
    const line = lines.find((l) => l.includes("coordinator:"))!;
    expect(line).toMatch(/coordinator: \/api\/macs\/agent\/poll: 403 /);
    // The job's log as its VM streams it: what came before, then this line, newest.
    expect(refusedAgent({ log: `joined as 4df26e67-6760-439c-bf0a-70e4284c8d31: 1 build and 1 simulator slots\n${line}\n` })).toBe(true);
  });
});
