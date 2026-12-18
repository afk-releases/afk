import { describe, expect, it, vi } from "vitest";

/**
 * The `conversation` job's spec in its filing mode (AFK-14300): built from
 * the Ask the row writes a request for, with the facts its briefing reads
 * (the client, the team, who set the block, the Ask and the words) and its
 * own surface, its `file_request` and the client's two document reads,
 * served and allowed alone, the client's own `file_request` not among them.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-filing-spec-"));
});

await import("./session-wire");
const { CLIENT_JOBS } = await import("./session-specs");
const { createClient } = await import("./store/bound/clients");
const { createSession } = await import("./store/bound/sessions");
const { changePersonState, createTeam } = await import("./store/bound/teams");
const { createProduct } = await import("./store/bound/products");
const { fileHold } = await import("./store/bound/todo-writes");
const { FILING_SURFACE } = await import("./job-profiles");

const tag = () => Math.random().toString(36).slice(2, 8);

describe("the filing spec (AFK-14300)", () => {
  it("briefs the session on the Ask, the team and the words, and serves its own surface alone", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
    const team = await createTeam({ clientId: acme.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    const working = { wall: "not_invited" as const, platform: "the portal", why: "no API", tried: "https://example.com/api" };
    const { hold: ask } = await fileHold({ productId: shop.id, hold: "ask", title: "Submit the change form", body: "", action: null, steps: [{ text: "Submit it" }], check: null, working, filedBy: { creator: "agent", sessionId: null }, forTodos: [] });
    const record = await createSession("client", acme.id, "File a request with Payments platform", "conversation");
    const at = new Date().toISOString();
    const named = { id: team.id, name: team.name };
    await changePersonState(ask.id, () => ({ state: "blocked", at, by: { id: "jo", name: "Jo Bell" }, block: { on: "team", team: named, words: "Who countersigns it?", request: null, failed: null }, told: null, writing: { sessionId: record.id, at, team: named, words: "Who countersigns it?" } }));
    const spec = await CLIENT_JOBS.conversation(acme.id, record.id);
    expect(spec.systemPromptAppend!.split("\n")[0]).toBe(`## Filing a request with Payments platform for ${acme.name}`);
    expect(spec.systemPromptAppend).toContain(`Jo Bell holds the Ask ${ask.ref}, "Submit the change form", and set it Blocked on Payments platform.`);
    expect([...spec.onlyTools!].sort()).toEqual([...FILING_SURFACE].map((t) => `mcp__harness__${t}`).sort());
    const served = (spec.mcpServers!.harness as unknown as { instance: { _registeredTools: Record<string, { description?: string }> } }).instance._registeredTools;
    expect(Object.keys(served).sort()).toEqual([...FILING_SURFACE].sort());
    expect(served.file_request.description).toContain("to the team and for the Ask you were started on, which afk fills");
  });
});
