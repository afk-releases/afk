import { describe, expect, it } from "vitest";
import { doRefOf, turnSubject, turnTodos } from "./turn-subject";

/* AFK-1945: the todos a manager's turn served, read off what woke it. */
describe("turnSubject", () => {
  const routed = (todo: string) => ({ type: "questions_routed", payload: { todo, questions: ["Which?"] } });

  it("names a routed batch's todo, a revived peer's, and a readiness list's", () => {
    expect(turnSubject([routed("AFK-1")])).toEqual(["AFK-1"]);
    expect(turnSubject([{ type: "peer_message_revived", payload: { todo: "AFK-2", from: "x", text: "" } }])).toEqual(["AFK-2"]);
    expect(turnSubject([{ type: "readiness_asked", payload: { todos: ["AFK-3", "AFK-4"] } }])).toEqual(["AFK-3", "AFK-4"]);
  });

  it("keeps every batch in one turn, each once, where noteStarter keeps one", () => {
    expect(turnSubject([routed("AFK-1"), routed("AFK-2"), routed("AFK-1")])).toEqual(["AFK-1", "AFK-2"]);
  });

  it("names a Do's message by its sender, from the result's origin or afk's relay", () => {
    expect(turnSubject([], { kind: "peer", from: "uds:/tmp/cc-socks/1.sock", name: "afk/do/AFK-9" })).toEqual(["AFK-9"]);
    expect(turnSubject([], { kind: "peer", from: "afk/do/AFK-9" })).toEqual(["AFK-9"]);
    expect(turnSubject([{ type: "peer_message_relayed", payload: { from: "shop/do/SHOP-12", text: "hi" } }])).toEqual(["SHOP-12"]);
    // A role's or an exploration's message names no todo, nor does a person.
    expect(turnSubject([], { kind: "peer", name: "afk/role/AFK-2770" })).toEqual([]);
    expect(turnSubject([], { kind: "human" })).toEqual([]);
  });

  it("serves none where a person typed into the turn, or a ref names a session", () => {
    expect(turnSubject([routed("AFK-1"), { type: "user_input", payload: { text: "hold on" } }])).toEqual([]);
    expect(turnSubject([{ type: "peer_message_revived", payload: { session: "AFK-5", from: "x", text: "" } }])).toEqual([]);
  });

  it("reads a wake's own first prompt as the platform's, not typed", () => {
    const wake = { type: "user_input", payload: { text: "Check these", wake: true } };
    expect(turnSubject([{ type: "readiness_asked", payload: { todos: ["AFK-3"] } }, wake])).toEqual(["AFK-3"]);
  });

  it("reads a Do's ref off its name only", () => {
    expect(doRefOf("acme-shop/do/ACME-1230")).toBe("ACME-1230");
    expect(doRefOf("afk/explore/AFK-1827")).toBeNull();
    expect(doRefOf(undefined)).toBeNull();
  });
});

describe("turnTodos", () => {
  const todos = new Map([
    ["AFK-1", { id: "t1", clientId: "c" }],
    ["AFK-2", { id: "t2", clientId: "c" }],
    ["GLOBEX-1", { id: "t3", clientId: "other" }],
  ]);

  it("keeps the refs that name a todo on the session's own client", () => {
    expect(turnTodos(["AFK-1", "AFK-1827", "AFK-2"], todos, "c")).toEqual(["t1", "t2"]);
    // Another client's todo: that client paid nothing.
    expect(turnTodos(["GLOBEX-1"], todos, "c")).toEqual([]);
    expect(turnTodos(["AFK-1"], todos, null)).toEqual([]);
  });
});
