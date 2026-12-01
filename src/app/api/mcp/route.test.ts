import { describe, expect, it } from "vitest";
import { POST } from "./route";
import { FRONT_DOOR_PREAMBLE, INTENT_ON_TODOS_RULE } from "@/lib/preambles";

/**
 * AFK-361, on the HTTP front door: outside sessions get the same tool set as
 * in-app ones (`docs-mcp.ts`'s in-process path has its own proof in
 * `tool.test.ts`), and used to have it validated by a `z.object(shape)`
 * built fresh and non-strict on every call — an unknown key parsed away with
 * no error, on this path too.
 */

async function call(name: string, args: Record<string, unknown>) {
  const req = new Request("http://x/api/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = await POST(req);
  return res.json();
}

describe("api/mcp tools/call", () => {
  it("refuses an unknown key rather than silently dropping it", async () => {
    const body = await call("list_clients", { scope: "everything" });
    expect(body.error).toBeDefined();
    expect(body.error.message).toContain("scope");
  });

  it("names the nearest real key for create_doc's own name mismatch with add_todo", async () => {
    // create_doc takes epic_id; add_todo takes epic (AFK-361's own example,
    // the other way round) — a session that just called add_todo and reaches
    // for the same name here should be told, not parsed around.
    const body = await call("create_doc", { title: "x", content: "y", epic: "e1" });
    expect(body.error).toBeDefined();
    expect(body.error.message).toContain('"epic"');
    expect(body.error.message).toContain('did you mean "epic_id"');
  });

  it("still runs a well-formed call", async () => {
    const body = await call("list_products", {});
    expect(body.result).toBeDefined();
    expect(body.error).toBeUndefined();
  });
});

describe("api/mcp tools/list", () => {
  it("advertises the same schema tools/call enforces", async () => {
    const req = new Request("http://x/api/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const body = await (await POST(req)).json();
    const listClients = body.result.tools.find((t: { name: string }) => t.name === "list_clients");
    expect(listClients.inputSchema.additionalProperties).toBe(false);
  });
});

/**
 * AFK-166: the front door has no briefing, and Claude Code defers its tools,
 * so a rule only `add_todo`'s description stated reached an outside session
 * only once it had loaded `add_todo`. A server's instructions load at session
 * start whatever is deferred, so the preamble rides on `initialize`.
 */
describe("api/mcp initialize", () => {
  it("answers with the front door's preamble as its instructions", async () => {
    const req = new Request("http://x/api/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    });
    const body = await (await POST(req)).json();
    expect(body.result.instructions).toBe(FRONT_DOOR_PREAMBLE);
    expect(body.result.instructions).toContain(INTENT_ON_TODOS_RULE);
    // Claude Code's cap on a server's instructions.
    expect(body.result.instructions.length).toBeLessThanOrEqual(4096);
  });
});
