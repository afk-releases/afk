import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { InputOrder, MCP_MEND_SUBTYPE, McpMend, type McpMendAttempt, type McpMendCli, mcpMendMessage, mendable } from "./mcp-mend";

/** A CLI whose servers stand as given, reconnecting a server by `reconnect`'s rule. */
function cliOf(statuses: Record<string, string>, reconnect: (name: string) => Promise<void> = async () => {}) {
  const asked: string[] = [];
  const cli: McpMendCli = {
    mcpServerStatus: async () => Object.entries(statuses).map(([name, status]) => ({ name, status })),
    reconnectMcpServer: async (name) => {
      asked.push(name);
      await reconnect(name);
      statuses[name] = "connected";
    },
  };
  return { cli, asked };
}

function mendOf(served: string[], cli: McpMendCli | null, limitMs?: number) {
  const records: McpMendAttempt[] = [];
  const mend = new McpMend(served, () => cli, () => {}, (a) => records.push(a), limitMs);
  return { mend, records };
}

describe("McpMend (AFK-7271)", () => {
  it("reconnects each server it serves that the CLI reports failed, and records each attempt before and after", async () => {
    const { cli, asked } = cliOf({ harness: "failed", playwright: "failed", afk: "connected" });
    const { mend, records } = mendOf(["harness", "afk"], cli);
    expect(await mend.mend()).toEqual(["harness"]);
    // playwright is the session's own server, not one the runner relays.
    expect(asked).toEqual(["harness"]);
    expect(records).toEqual([{ server: "harness", before: "failed", after: "connected" }]);
    expect(mcpMendMessage(records[0])).toEqual({ type: "system", subtype: MCP_MEND_SUBTYPE, server: "harness", before: "failed", after: "connected" });
  });

  it("asks nothing of a CLI whose servers are all up", async () => {
    const { cli, asked } = cliOf({ harness: "connected" });
    const { mend, records } = mendOf(["harness"], cli);
    expect(await mend.mend()).toEqual([]);
    expect(asked).toEqual([]);
    expect(records).toEqual([]);
  });

  it("records a reconnect the CLI refused, and tries again at the next mend once the hub answers", async () => {
    let hubUp = false;
    const { cli, asked } = cliOf({ harness: "failed" }, async () => {
      if (!hubUp) throw new Error('MCP server "harness" connection timed out after 30000ms');
    });
    const { mend, records } = mendOf(["harness"], cli);
    expect(await mend.mend()).toEqual([]);
    expect(records).toEqual([{ server: "harness", before: "failed", after: "failed", error: 'MCP server "harness" connection timed out after 30000ms' }]);
    hubUp = true;
    expect(await mend.mend()).toEqual(["harness"]);
    expect(asked).toEqual(["harness", "harness"]);
    expect(records[1]).toEqual({ server: "harness", before: "failed", after: "connected" });
  });

  it("lets the turn go ahead after its limit, and joins the reconnect still under way rather than starting another", async () => {
    let finish: () => void = () => {};
    const { cli, asked } = cliOf({ harness: "failed" }, () => new Promise<void>((r) => (finish = r)));
    const { mend, records } = mendOf(["harness"], cli, 20);
    expect(await mend.mend()).toEqual([]);
    expect(await mend.mend()).toEqual([]);
    expect(asked).toEqual(["harness"]);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(records).toEqual([{ server: "harness", before: "failed", after: "connected" }]);
  });

  it("passes a message through untouched on an engine with no MCP status", async () => {
    const bare = { interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, supportedModels: async () => [], close: () => {} };
    expect(mendable(bare)).toBeNull();
    expect(mendable(null)).toBeNull();
    const { mend, records } = mendOf(["harness"], mendable(bare));
    expect(await mend.mend()).toEqual([]);
    expect(records).toEqual([]);
  });

  it("goes ahead where the CLI can't say how its servers stand", async () => {
    const cli: McpMendCli = {
      mcpServerStatus: async () => {
        throw new Error("the CLI is gone");
      },
      reconnectMcpServer: async () => {
        throw new Error("never asked");
      },
    };
    expect(await mendOf(["harness"], cli).mend.mend()).toEqual([]);
  });
});

describe("InputOrder (AFK-7566)", () => {
  it("logs a step that throws, and the message after it still reaches the CLI", async () => {
    const logged: unknown[][] = [];
    const order = new InputOrder((...args) => logged.push(args));
    const pushed: string[] = [];
    void order.next(async () => {
      throw new Error("the mend broke");
    });
    await order.next(() => pushed.push("hello"));
    expect(pushed).toEqual(["hello"]);
    expect(logged).toEqual([["input: a step failed, and the next goes ahead:", "the mend broke"]]);
  });

  it("runs each step only once the one before has settled, in the order given", async () => {
    const order = new InputOrder(() => {});
    const ran: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    void order.next(async () => {
      await held;
      ran.push("first");
    });
    const second = order.next(() => ran.push("second"));
    await Promise.resolve();
    expect(ran).toEqual([]);
    release();
    await second;
    expect(ran).toEqual(["first", "second"]);
  });
});

/** Claude Code itself, where a pod's image put it: absent from a checks pod, so its test skips there. */
const REAL_CLI = process.env.AFK_REAL_CLI ?? "/opt/afk/bin/claude";

describe.skipIf(!existsSync(REAL_CLI))("McpMend against Claude Code itself (AFK-7271)", () => {
  it("finds the harness Claude Code gave up on as it started, and has it connected with its tools, with no turn run", async () => {
    // An MCP server that answers nothing while `stalled`, as the hub's door did behind 15 Nov's queue.
    let stalled = true;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method !== "POST") return void res.writeHead(405).end();
        if (stalled) return;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params: { protocolVersion?: string } };
        if (body.id === undefined) return void res.writeHead(202).end();
        const result =
          body.method === "initialize"
            ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "harness", version: "1" } }
            : body.method === "tools/list"
              ? { tools: [{ name: "close_todo", description: "Close a todo", inputSchema: { type: "object", properties: {} } }] }
              : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const dir = mkdtempSync(path.join(tmpdir(), "mcp-mend-"));
    // No message is ever sent, so no model is called.
    let release: () => void = () => {};
    const done = new Promise<void>((r) => (release = r));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      await done;
    }
    const q = query({
      prompt: input(),
      options: {
        pathToClaudeCodeExecutable: REAL_CLI,
        mcpServers: { harness: { type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/harness` } },
        env: { PATH: process.env.PATH ?? "", HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, "config"), MCP_TIMEOUT: "1000", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        cwd: dir,
      },
    });
    try {
      let status = "pending";
      for (let i = 0; i < 80 && status === "pending"; i++) {
        status = (await q.mcpServerStatus()).find((s) => s.name === "harness")?.status ?? "missing";
        if (status === "pending") await new Promise((r) => setTimeout(r, 250));
      }
      expect(status).toBe("failed");
      const records: McpMendAttempt[] = [];
      const mend = new McpMend(["harness"], () => mendable(q), () => {}, (a) => records.push(a));
      stalled = false;
      expect(await mend.mend()).toEqual(["harness"]);
      expect(records).toEqual([{ server: "harness", before: "failed", after: "connected" }]);
      const harness = (await q.mcpServerStatus()).find((s) => s.name === "harness");
      expect(harness?.tools?.map((t) => t.name)).toEqual(["close_todo"]);
    } finally {
      release();
      q.close();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
