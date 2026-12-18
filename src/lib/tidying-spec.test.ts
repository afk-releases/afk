import { describe, expect, it, vi } from "vitest";

/**
 * The `conversation` job's spec in its tidying mode (AFK-14298): built from
 * the team the row tidies, with the facts its briefing reads (the client,
 * the team, its holder and the conversation's date) and its own surface, its
 * two tools and the client's two document reads, served and allowed alone.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-tidying-spec-"));
});

await import("./session-wire");
const { CLIENT_JOBS } = await import("./session-specs");
const { createClient } = await import("./store/bound/clients");
const { createSession } = await import("./store/bound/sessions");
const { createTeam, setTeamHolder, setTidier, updateTeam, claimTidies } = await import("./store/bound/teams");
const { signInPerson } = await import("./store/bound/people");
const { createProduct } = await import("./store/bound/products");
const { createTodo, fileHold } = await import("./store/bound/todo-writes");
const { BY_HUMAN } = await import("./domain/todos");
const { TIDYING_SURFACE } = await import("./job-profiles");

const tag = () => Math.random().toString(36).slice(2, 8);

describe("the tidying spec (AFK-14298)", () => {
  it("briefs the session on its team, holder and date, and serves its own surface alone", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
    const team = await createTeam({ clientId: acme.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    const jo = await signInPerson({ issuer: "https://idp.example", subject: `jo-${tag()}`, name: "Jo Bell" });
    await setTeamHolder(team.id, jo.id);
    const work = await createTodo(shop.id, "Take refunds as store credit", BY_HUMAN, "");
    await fileHold({ productId: shop.id, hold: "request", title: "Split refunds?", body: "", action: null, check: null, request: { teamId: team.id, kind: "know", need: "Split refunds?", why: "Why", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null }, filedBy: { creator: "agent", sessionId: null }, forTodos: [work.ref] });
    await updateTeam(team.id, { nextConversationAt: "2027-01-07T10:00:00.000Z" });
    const [claimed] = (await claimTidies("2027-01-06T12:00:00.000Z", "2027-01-07T12:00:00.000Z")).filter((t) => t.id === team.id);
    const record = await createSession("client", acme.id, "Tidy Payments platform's requests before 7 Jan", "conversation");
    expect(await setTidier(team.id, record.id, claimed.for)).toBe(true);
    const spec = await CLIENT_JOBS.conversation(acme.id, record.id);
    expect(spec.systemPromptAppend!.split("\n")[0]).toBe(`## Tidying Payments platform's requests for ${acme.name}`);
    expect(spec.systemPromptAppend).toContain("Jo Bell meets Payments platform at the 7 Jan conversation.");
    expect([...spec.onlyTools!].sort()).toEqual([...TIDYING_SURFACE].map((t) => `mcp__harness__${t}`).sort());
    expect(spec.skills).toEqual([]);
    const served = (spec.mcpServers!.harness as unknown as { instance: { _registeredTools: Record<string, unknown> } }).instance._registeredTools;
    expect(Object.keys(served).sort()).toEqual([...TIDYING_SURFACE].sort());
  });

  it("refuses a row that tidies no team and reads no conversation", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const record = await createSession("client", acme.id, "Nothing", "conversation");
    await expect(CLIENT_JOBS.conversation(acme.id, record.id)).rejects.toThrow("a conversation's reader starts only on a filed conversation");
  });
});
