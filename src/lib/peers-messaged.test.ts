import { describe, expect, it } from "vitest";
import { appendSessionEvent, createSession, peersMessaged } from "@/lib/store/bound/sessions";

/**
 * Who a session has messaged (AFK-1696): the `to` of each `SendMessage` its
 * model called, which `land` reads to say which overlapping sessions haven't
 * heard from it yet.
 */

function assistant(content: unknown, parent: string | null = null) {
  return { type: "assistant", parent_tool_use_id: parent, message: { id: crypto.randomUUID(), content } };
}

describe("peersMessaged", () => {
  it("reads the to of every SendMessage the session's model called, once each", async () => {
    const session = await createSession("todo", crypto.randomUUID(), "A Do");
    await appendSessionEvent(session.id, "sdk", assistant([
      { type: "text", text: "Telling my peers." },
      { type: "tool_use", id: "t1", name: "SendMessage", input: { to: "afk/do/AFK-1561", message: "plan" } },
      { type: "tool_use", id: "t2", name: "SendMessage", input: { to: "afk/role/AFK-1451", message: "plan" } },
    ]));
    await appendSessionEvent(session.id, "sdk", assistant([{ type: "tool_use", id: "t3", name: "SendMessage", input: { to: "afk/do/AFK-1561", message: "landing" } }]));
    // Not a message: another tool, a result, a string content, another session's
    await appendSessionEvent(session.id, "sdk", assistant([{ type: "tool_use", id: "t4", name: "mcp__harness__land", input: { to: "afk/do/AFK-9" } }]));
    await appendSessionEvent(session.id, "sdk", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    await appendSessionEvent(session.id, "sdk", assistant("plain text"));
    await appendSessionEvent(session.id, "user_input", { text: "SendMessage" });
    const other = await createSession("todo", crypto.randomUUID(), "Another");
    await appendSessionEvent(other.id, "sdk", assistant([{ type: "tool_use", id: "t5", name: "SendMessage", input: { to: "afk/do/AFK-1562", message: "x" } }]));

    expect((await peersMessaged(session.id)).sort()).toEqual(["afk/do/AFK-1561", "afk/role/AFK-1451"]);
    expect(await peersMessaged(crypto.randomUUID())).toEqual([]);
  });
});
