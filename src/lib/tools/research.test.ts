import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * research's stored form (AFK-7504): a call through afk-tool returns at
 * once, and what the research came to reaches the session as a message,
 * told as a stored answer is.
 */
const world = vi.hoisted(() => ({
  release: null as null | ((r: unknown) => void),
  asked: [] as string[],
  told: [] as { asker: unknown; message: string; event: unknown }[],
  sessions: new Map<string, { altitude: string; attachId: string }>(),
}));

vi.mock("../research/research", () => ({
  research: (_sessionId: string, question: string) => {
    world.asked.push(question);
    return new Promise((r) => (world.release = r));
  },
}));
vi.mock("../store/bound/sessions", () => ({ getSession: async (id: string) => world.sessions.get(id) ?? null }));
vi.mock("../session-tells", () => ({
  sessionTells: {
    tellAsker: async (asker: unknown, message: (ref: string) => { text: string } | string, event: unknown) => {
      const said = message("AFK-1");
      world.told.push({ asker, message: typeof said === "string" ? said : JSON.stringify(said), event });
      return "told";
    },
  },
}));

const { answerCommand, answerRpc, toolSet } = await import("../mcp-rpc");
const { STORED_LINE } = await import("../call-via");
const { RESEARCH_STORED_NOTE, researchTools } = await import("./research");

const ANSWER = { research_output: true, note: "Research output", status: "answered", answer: "Node 24 drops it.", sources: [], fetches: [], run: "run-1" };
const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "research", arguments: { question: "When did Node drop require(esm) flags?" } } };
const until = async (fn: () => boolean) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  return fn();
};

beforeEach(() => {
  world.release = null;
  world.asked = [];
  world.told = [];
  world.sessions.set("do-1", { altitude: "todo", attachId: "todo-1" });
  world.sessions.set("explore-1", { altitude: "product", attachId: "product-1" });
});

describe("research through afk-tool", () => {
  it("returns at once, stored, and tells a Do what came back as a message once it does", async () => {
    const set = toolSet("harness", researchTools("do-1"));
    const answer = await answerCommand(set, call);
    const content = (answer?.result as { content: { text: string }[] }).content;
    expect(content[0].text).toBe(STORED_LINE);
    expect(JSON.parse(content[1].text)).toEqual({ research_output: true, status: "running", note: RESEARCH_STORED_NOTE });
    expect(await until(() => world.asked.length === 1)).toBe(true);
    expect(world.told).toEqual([]);

    world.release!(ANSWER);
    expect(await until(() => world.told.length === 1)).toBe(true);
    expect(world.told[0].asker).toEqual({ todoId: "todo-1", sessionId: "do-1" });
    expect(world.told[0].event).toEqual({ type: "research_told", payload: { run: "run-1", status: "answered" } });
    expect(world.told[0].message).toContain('Your research request came back. You asked: "When did Node drop require(esm) flags?".');
    expect(world.told[0].message).toContain("Node 24 drops it.");
  });

  it("tells a session above a todo by its own session", async () => {
    const set = toolSet("harness", researchTools("explore-1"));
    await answerCommand(set, call);
    expect(await until(() => world.release !== null)).toBe(true);
    world.release!({ ...ANSWER, status: "refused", reason: "it names a client" });
    expect(await until(() => world.told.length === 1)).toBe(true);
    expect(world.told[0].asker).toEqual({ todoId: null, sessionId: "explore-1" });
  });

  it("waits for the answer inline from the engine's own MCP client, as it always has", async () => {
    const set = toolSet("harness", researchTools("do-1"));
    const pending = answerRpc(set, call);
    expect(await until(() => world.release !== null)).toBe(true);
    world.release!(ANSWER);
    const content = ((await pending)?.result as { content: { text: string }[] }).content;
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0].text)).toEqual(ANSWER);
    expect(world.told).toEqual([]);
  });
});
