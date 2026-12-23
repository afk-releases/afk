import { describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import {
  AGENDA_TOOL,
  COMMAND_TOOL,
  commandOutcome,
  agendaCount,
  agendaFrom,
  agendaIsLive,
  consentMessage,
  denialAuthorisable,
  denialIsOutage,
  designsFrom,
  holderName,
  publishedDesign,
  QUESTIONS_TOOL,
  denialReason,
  toolHeaderParts,
  toolSummary,
  Transcript,
  type Decision,
  type Item,
} from "@/lib/transcript";
import { formatCommandRouted } from "@/lib/command-outcome";
import { unresumedLine } from "@/lib/revive-words";
import { commandFieldsRefusal } from "@/lib/command-card";
import { relayAmbiguousReason, relayDeliveredReason, relayNoPeerReason } from "@/lib/peer-relay";
import { peerExplorationStillWakingReason, peerRoleDeliveredReason, peerRoleNotDeliveredReason, peerRoleStillWakingReason, peerSavedReason } from "@/lib/rest";

/**
 * Hand-built fixtures matching the real persisted stream shapes: top-level
 * event types come from session-manager's emitters, `sdk` payloads are the
 * Agent SDK messages passed through verbatim.
 */
let seq = 0;
function ev(type: string, payload: unknown): SessionEvent {
  return { seq: ++seq, sessionId: "s1", type, payload, createdAt: "2026-08-25T00:00:00Z" };
}

function sdk(payload: Record<string, unknown>): SessionEvent {
  return ev("sdk", payload);
}

function replay(events: SessionEvent[]): Transcript {
  const t = new Transcript();
  for (const e of events) t.apply(e);
  return t;
}

/** The rows without their ids, for the tests that pin a row's whole shape. */
function bare(items: Item[]): Omit<Item, "id">[] {
  return items.map(({ id: _id, ...rest }) => rest);
}

/** SDK stream_event wrapper. */
function stream(event: Record<string, unknown>): SessionEvent {
  return sdk({ type: "stream_event", event });
}

describe("simple events", () => {
  it("renders an admission cell's pod loss as sessions from before every cell placed by Kubernetes stored it (AFK-3978, AFK-4213, AFK-11053)", () => {
    const words = "The node was low on resource: memory.";
    const t = replay([
      ev("pod_ended", { reason: "oom_killed", at: "2026-11-20T10:00:00.000Z", limitBytes: 1.5 * 1024 ** 3 }),
      ev("error", { message: "its pod ran out of memory at 1.5 GiB", lost: "mid_turn" }),
      ev("runner_lost", { kind: "mid_turn", cause: "oom_killed", limitBytes: 1.5 * 1024 ** 3 }),
      ev("cell_oom", { line: "its pod ran out of memory at 1.5 GiB" }),
      ev("cell_oom", {}),
      ev("error", { message: `its pod was evicted again, 42s after its revive, so it was not revived again: ${words}` }),
      ev("runner_lost", { kind: "mid_turn", cause: "evicted", message: words }),
      ev("cell_evicted", { line: `its pod was evicted: ${words}` }),
      ev("cell_evicted", {}),
    ]);
    const rows = bare(t.items).map((i) => [i.kind, (i as { text?: string }).text]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["error", "its pod ran out of memory at 1.5 GiB"],
        ["info", "revived in a new pod, after its pod ran out of memory"],
        ["info", "its pod ran out of memory at 1.5 GiB"],
        ["info", "its pod ran out of memory"],
        ["error", `its pod was evicted again, 42s after its revive, so it was not revived again: ${words}`],
        ["info", "revived in a new pod, after its pod was evicted"],
        ["info", `its pod was evicted: ${words}`],
        ["info", "its pod was evicted"],
      ]),
    );
  });

  it("renders user input", () => {
    const t = replay([ev("user_input", { text: "hello" })]);
    expect(bare(t.items)).toEqual([{ kind: "user", text: "hello", attachments: undefined, at: "2026-08-25T00:00:00Z" }]);
  });

  it("carries who typed it, and when, onto the user row (AFK-1038)", () => {
    const t = replay([ev("user_input", { text: "hi", person: { id: "p-sam", name: "Sam Okafor" } })]);
    expect(bare(t.items)).toEqual([
      { kind: "user", text: "hi", attachments: undefined, person: { id: "p-sam", name: "Sam Okafor" }, at: "2026-08-25T00:00:00Z" },
    ]);
  });

  it("names who allowed a permission, and who answered a stored card (AFK-1038)", () => {
    const by = { id: "p-jo", name: "Jo Bell" };
    const t = replay([
      ev("permission_request", { requestId: "r1", toolName: "Bash", input: { command: "ls" } }),
      ev("permission_resolved", { requestId: "r1", allow: true, byPerson: by }),
      ev("sitting_answered", { card: true, answers: [{ question: "Q?", labels: ["Yes"], recommended: true, by }] }),
    ]);
    const rows = bare(t.items) as Record<string, unknown>[];
    expect(rows.find((r) => r.kind === "permission")).toMatchObject({ allow: true, by });
    expect(rows.find((r) => r.kind === "answer")).toMatchObject({ question: "Q?", labels: ["Yes"], recommended: true, person: by, where: "inbox" });
  });

  it("folds afk's own prompt to a prompt row, never a person's (AFK-7380)", () => {
    const t = replay([
      ev("user_input", { text: "Use the afk:verify-plan skill to verify AFK-12's draft plan.", wake: true }),
      ev("user_input", { text: "Use the afk:do-todo skill to do AFK-7380.", wake: true }),
      // A Do's opening line from before the start marked it.
      ev("user_input", { text: "Use the afk:do-todo skill to do DS-41." }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "prompt", text: "Use the afk:verify-plan skill to verify AFK-12's draft plan.", at: "2026-08-25T00:00:00Z" },
      { kind: "prompt", text: "Use the afk:do-todo skill to do AFK-7380.", at: "2026-08-25T00:00:00Z" },
      { kind: "prompt", text: "Use the afk:do-todo skill to do DS-41.", at: "2026-08-25T00:00:00Z" },
    ]);
  });

  it("keeps a person-less row that isn't afk's as the user's, and a person's typed opening line as theirs (AFK-7380)", () => {
    const sam = { id: "p-sam", name: "Sam Okafor" };
    const t = replay([
      ev("user_input", { text: "Use the afk:do-todo skill to do AFK-7380 and AFK-7381." }),
      ev("user_input", { text: "Use the afk:do-todo skill to do AFK-7380.", person: sam }),
    ]);
    expect(t.items.map((i) => i.kind)).toEqual(["user", "user"]);
  });

  it("carries attachment refs, never bytes, onto the user row", () => {
    const ref = { id: "att-1", name: "shot.png", mediaType: "image/png", size: 8 };
    const t = replay([ev("user_input", { text: "look", attachments: [ref] })]);
    expect(bare(t.items)).toEqual([{ kind: "user", text: "look", attachments: [ref], at: "2026-08-25T00:00:00Z" }]);
  });

  it("records model changes as info rows and updates the model", () => {
    const t = replay([ev("model_changed", { model: "claude-opus-5" })]);
    expect(t.model).toBe("claude-opus-5");
    expect(bare(t.items)).toEqual([{ kind: "info", text: "model changed · claude-opus-5" }]);
  });

  it("says a Do waited an hour on its task and was told before afk parks it (AFK-13477)", () => {
    const t = replay([ev("ceiling_told", { todo: "AFK-7" })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "AFK-7 waited an hour on a background task · told before afk parks it" }]);
  });

  it("says a batch asked again came back from what its holder had already settled (AFK-7558)", () => {
    const t = replay([
      ev("settled_answers_returned", { origin: "AFK-12", originSessionId: "s-1", questions: ["Columns?"] }),
      ev("settled_answers_returned", { origin: "AFK-12", originSessionId: "s-1", questions: ["Columns?", "Tabs?"] }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "AFK-12 had already settled this question, so it was not asked again" },
      { kind: "info", text: "AFK-12 had already settled these 2 questions, so they were not asked again" },
    ]);
  });

  it("folds the user stepping into a preparation to the platform's join line (AFK-448)", () => {
    const t = replay([ev("demo_joined", { deck: "d1" })]);
    expect(bare(t.items)).toEqual([
      {
        kind: "info",
        text: "You've joined, so you go through the deck together. If it asks you something, nothing fails.",
      },
    ]);
  });

  it("closes the transcript with the line the End button leaves", () => {
    const t = replay([
      sdk({ type: "system", subtype: "init", model: "claude-opus-5" }),
      ev("session_ended", { by: "you" }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "session started · claude-opus-5" },
      { kind: "info", text: "session ended · by you" },
    ]);
  });

  it("says a session afk ended on finishing finished, as a state (AFK-1991)", () => {
    const t = replay([
      ev("session_ended", { by: "finished" }),
      ev("session_ended", { by: "finished", stamped: true }),
      ev("session_ended", { by: "finished", verified: true }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "session ended · finished" },
      { kind: "info", text: "session ended · finished, pass stamped" },
      { kind: "info", text: "session ended · finished, verdict recorded" },
    ]);
  });

  it("says a Do afk parked from its rest was parked, and how it comes back (AFK-892, AFK-2973)", () => {
    const t = replay([
      ev("session_ended", { by: "afk", parked: "stalled" }),
      ev("session_ended", { by: "afk", parked: "asking" }),
      ev("session_ended", { by: "afk", parked: "waiting" }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "session ended · parked by afk after ten minutes stalled · Revive brings it back" },
      { kind: "info", text: "session ended · parked by afk after ten minutes still asking you · Revive brings it back" },
      { kind: "info", text: "session ended · parked by afk after waiting an hour on a background task · Revive brings it back" },
    ]);
  });

  it("opens a fresh Do a pressed Revive started saying its Do couldn't be resumed (AFK-11146)", () => {
    const t = replay([ev("start_unresumed", { todo: "AFK-9" })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: unresumedLine("AFK-9") }]);
  });

  it("says a role afk ended idle was ended by afk after an hour idle (AFK-8246)", () => {
    const t = replay([ev("session_ended", { by: "afk", idle: true }), ev("session_ended", { by: "afk" })]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "session ended · by afk after an hour idle" },
      { kind: "info", text: "session ended · by afk" },
    ]);
  });

  it("says a role afk ended idle to make room names the work it made room for (AFK-11533)", () => {
    const t = replay([
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: "AFK-12", job: "do" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: "AFK-34", job: "verify" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "do" } }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "session ended · by afk, idle, to make room for AFK-12's Do" },
      { kind: "info", text: "session ended · by afk, idle, to make room for AFK-34's Verify" },
      { kind: "info", text: "session ended · by afk, idle, to make room for a Do" },
    ]);
  });

  it("says a role afk ended idle to make room for a role's or another session's pod names its job, never a Do (AFK-14628), and a check's or a recording's pod as one (AFK-14833)", () => {
    const t = replay([
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "tech_lead" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "ops_manager" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "explore" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "architecture" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "conversation" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "check" } }),
      ev("session_ended", { by: "afk", idle: true, roomFor: { ref: null, job: "record" } }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "session ended · by afk, idle, to make room for a tech lead session" },
      { kind: "info", text: "session ended · by afk, idle, to make room for an ops manager session" },
      { kind: "info", text: "session ended · by afk, idle, to make room for an exploration" },
      { kind: "info", text: "session ended · by afk, idle, to make room for a codebase pass" },
      { kind: "info", text: "session ended · by afk, idle, to make room for a conversation session" },
      { kind: "info", text: "session ended · by afk, idle, to make room for a session" },
      { kind: "info", text: "session ended · by afk, idle, to make room for a landing's check" },
      { kind: "info", text: "session ended · by afk, idle, to make room for a journey's recording" },
    ]);
  });

  it("says a Verify afk ended idle was idle with no verdict (AFK-11200)", () => {
    const t = replay([ev("session_ended", { by: "afk", verifyIdle: true })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "session ended · by afk, idle with no verdict" }]);
  });

  it("says a click op driver afk ended idle was signed out first, and afk's other ends of a driver are afk's (AFK-11406)", () => {
    const t = replay([ev("session_ended", { by: "afk", driverIdle: true })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "session ended · by afk, idle with the click op unfinished, signed out first" }]);
    expect(bare(replay([ev("session_ended", { by: "afk" })]).items)).toEqual([{ kind: "info", text: "session ended · by afk" }]);
  });

  it("says where a restored board lost a runner's messages (AFK-711)", () => {
    const t = replay([ev("runner_gap", { from: 2096, to: 5902 })]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "3807 messages lost · the board was restored behind this session's runner (entries 2096–5902)" },
    ]);
  });

  it("renders errors", () => {
    const t = replay([ev("error", { message: "boom" })]);
    expect(bare(t.items)).toEqual([{ kind: "error", text: "boom" }]);
  });

  /**
   * Waiting out an API outage (AFK-96). Two things are being asserted and the
   * second matters more than the first: the line reads well, and there is no
   * `user` item anywhere near it. The platform types "Please continue" on
   * your behalf and must never leave a bubble claiming you did — every
   * consumer that reasons about "has the human spoken" reads `user_input`.
   */
  it("renders a scheduled retry as an info line, never a user bubble", () => {
    const t = replay([
      ev("retry_scheduled", {
        kind: "overloaded",
        status: 529,
        attempt: 1,
        maxAttempts: 240,
        delayMs: 60_000,
      }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "api error · 529 overloaded · retrying in 60s (1/240)" },
    ]);
    expect(t.items.some((i) => i.kind === "user")).toBe(false);
  });

  /* `server_error` is the kind behind the quoted 500; the underscore is the
     SDK's, not something to show a human. */
  it("spells the error kind out", () => {
    const t = replay([
      ev("retry_scheduled", {
        kind: "server_error",
        status: 500,
        attempt: 7,
        maxAttempts: 240,
        delayMs: 60_000,
      }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "api error · 500 server error · retrying in 60s (7/240)" },
    ]);
  });

  /* A request that never got an HTTP response — a reset or a timeout — has no
     status, so the cause is composed from whichever halves are there. */
  it("drops the status when the request never got one", () => {
    const t = replay([
      ev("retry_scheduled", {
        kind: "unknown",
        status: null,
        attempt: 240,
        maxAttempts: 240,
        delayMs: 60_000,
      }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "api error · unknown · retrying in 60s (240/240)" },
    ]);
  });

  /* Running out of budget is the one part of this the human has to see, so it
     lands as an error row rather than another italic line nobody reads. */
  it("renders the give-up as an error row", () => {
    const t = replay([
      ev("error", {
        message:
          "Claude.ai has been failing for 4h (240 attempts). Retrying stopped — send a message to pick it up.",
      }),
    ]);
    expect(bare(t.items)).toEqual([
      {
        kind: "error",
        text: "Claude.ai has been failing for 4h (240 attempts). Retrying stopped — send a message to pick it up.",
      },
    ]);
  });

  it("announces the session once even when init re-fires", () => {
    const t = replay([
      sdk({ type: "system", subtype: "init", model: "claude-opus-5" }),
      sdk({ type: "system", subtype: "init", model: "claude-sonnet-5" }),
    ]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "session started · claude-opus-5" }]);
    // The model still tracks the latest init.
    expect(t.model).toBe("claude-sonnet-5");
  });
});

describe("permissions", () => {
  it("resolves an allow onto the matching request", () => {
    const t = replay([
      ev("permission_request", { requestId: "r1", toolName: "Bash", input: { command: "ls" } }),
      ev("permission_resolved", { requestId: "r1", allow: true }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "permission" }>;
    expect(item.kind).toBe("permission");
    expect(item.toolName).toBe("Bash");
    expect(item.allow).toBe(true);
    expect(item.denyMessage).toBeUndefined();
  });

  it("resolves a deny with the human's typed message", () => {
    const t = replay([
      ev("permission_request", {
        requestId: "r2",
        toolName: "Write",
        input: { file_path: "/etc/passwd" },
        reason: "writes outside the worktree",
      }),
      ev("permission_resolved", { requestId: "r2", allow: false, message: "use /tmp instead" }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "permission" }>;
    expect(item.allow).toBe(false);
    expect(item.reason).toBe("writes outside the worktree");
    expect(item.denyMessage).toBe("use /tmp instead");
  });

  // AFK-703: afk restarted under a card and the runner asked again.
  it("marks an unanswered request replaced when a second one arrives", () => {
    const t = replay([
      ev("permission_request", { requestId: "old", toolName: "mcp__harness__ops_policy", input: {} }),
      ev("permission_request", { requestId: "new", toolName: "mcp__harness__ops_policy", input: {} }),
      ev("permission_resolved", { requestId: "new", allow: true }),
    ]);
    const [old, fresh] = t.items as Extract<Item, { kind: "permission" }>[];
    expect(old.replaced).toBe(true);
    expect(old.allow).toBeUndefined();
    expect(fresh.replaced).toBeUndefined();
    expect(fresh.allow).toBe(true);
  });

  it("closes a request as replaced, never as a no", () => {
    const t = replay([
      ev("permission_request", { requestId: "old", toolName: "Bash", input: {} }),
      ev("permission_resolved", { requestId: "old", replaced: true }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "permission" }>;
    expect(item.replaced).toBe(true);
    expect(item.allow).toBeUndefined();
  });

  // AFK-817: a card never outlives the process that asked it.
  it("closes a request as gone, never as a no", () => {
    const t = replay([
      ev("permission_request", { requestId: "old", toolName: "Bash", input: {} }),
      ev("permission_resolved", { requestId: "old", gone: true }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "permission" }>;
    expect(item.gone).toBe(true);
    expect(item.allow).toBeUndefined();
  });

  it("heals a log from before the gone event: a card open at an end, or under a new process, is gone", () => {
    for (const status of ["ended", "error", "starting"]) {
      const t = replay([
        ev("permission_request", { requestId: "a", toolName: "Bash", input: {} }),
        ev("permission_resolved", { requestId: "a", allow: true }),
        ev("permission_request", { requestId: "b", toolName: "mcp__harness__request_command", input: {} }),
        ev("status", { status }),
      ]);
      const [a, b] = t.items.filter((i) => i.kind === "permission") as Extract<Item, { kind: "permission" }>[];
      expect(a.gone).toBeUndefined();
      expect(b.gone).toBe(true);
    }
  });

  it("leaves an answered request alone when the next one arrives", () => {
    const t = replay([
      ev("permission_request", { requestId: "a", toolName: "Bash", input: {} }),
      ev("permission_resolved", { requestId: "a", allow: false }),
      ev("permission_request", { requestId: "b", toolName: "Bash", input: {} }),
    ]);
    const [a, b] = t.items as Extract<Item, { kind: "permission" }>[];
    expect(a.replaced).toBeUndefined();
    expect(a.allow).toBe(false);
    expect(b.replaced).toBeUndefined();
  });

  it("ignores a resolution for an unknown request", () => {
    const t = replay([ev("permission_resolved", { requestId: "ghost", allow: true })]);
    expect(bare(t.items)).toEqual([]);
  });
});

describe("streaming", () => {
  it("accumulates text deltas into a streaming item", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
    ]);
    expect(bare(t.items)).toEqual([{ kind: "text", text: "Hello", streaming: true }]);
  });

  it("accumulates thinking deltas into a streaming item", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
    ]);
    expect(bare(t.items)).toEqual([{ kind: "thinking", text: "hmm", streaming: true }]);
  });

  it("accumulates tool_use input json and parses it at block stop", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"comm' } }),
      stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'and":"ls"}' } }),
      stream({ type: "content_block_stop", index: 1 }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "tool", toolId: "t1", name: "Bash", input: { command: "ls" }, streaming: true, at: "2026-08-25T00:00:00Z" },
    ]);
  });

  it("keeps unparsable tool json as the raw string", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cut off' } }),
      stream({ type: "content_block_stop", index: 0 }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "tool" }>;
    expect(item.input).toBe('{"cut off');
  });

  it("parses an empty tool json buffer as {}", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "TodoWrite" } }),
      stream({ type: "content_block_stop", index: 0 }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "tool" }>;
    expect(item.input).toEqual({});
  });

  it("replaces streaming placeholders with the final assistant message", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }),
      sdk({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "let me think" },
            { type: "text", text: "final answer" },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a/b.ts" } },
          ],
        },
      }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "thinking", text: "let me think" },
      { kind: "text", text: "final answer" },
      {
        kind: "tool",
        toolId: "t1",
        name: "Read",
        input: { file_path: "/a/b.ts" },
        result: undefined,
        isError: undefined,
        at: "2026-08-25T00:00:00Z",
      },
    ]);
  });

  it("skips whitespace-only text and thinking blocks in the final message", () => {
    const t = replay([
      sdk({ type: "assistant", message: { content: [{ type: "text", text: "  \n" }, { type: "thinking", thinking: "" }] } }),
    ]);
    expect(bare(t.items)).toEqual([]);
  });

  it("clears all streaming flags when the turn's result arrives", () => {
    const t = replay([
      stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
      stream({ type: "content_block_start", index: 1, content_block: { type: "text" } }),
      stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "cut off" } }),
      sdk({ type: "result", subtype: "success" }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "thinking", text: "", streaming: false },
      { kind: "text", text: "cut off", streaming: false },
    ]);
  });
});

describe("tool results", () => {
  const toolUse = sdk({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
  });
  const toolResult = sdk({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "file.txt" }] },
  });

  it("attaches a result arriving after its tool_use", () => {
    const t = replay([toolUse, toolResult]);
    const item = t.items[0] as Extract<Item, { kind: "tool" }>;
    expect(item.result).toBe("file.txt");
    expect(item.isError).toBe(false);
  });

  it("buffers a result arriving before its tool_use and attaches it on arrival", () => {
    const t = replay([toolResult, toolUse]);
    expect(t.items).toHaveLength(1);
    const item = t.items[0] as Extract<Item, { kind: "tool" }>;
    expect(item.result).toBe("file.txt");
    expect(item.isError).toBe(false);
  });

  it("marks error results and flattens block-array content", () => {
    const t = replay([
      toolUse,
      sdk({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              is_error: true,
              content: [{ type: "text", text: "command failed" }, { type: "image" }],
            },
          ],
        },
      }),
    ]);
    const item = t.items[0] as Extract<Item, { kind: "tool" }>;
    expect(item.result).toBe("command failed\n[image]");
    expect(item.isError).toBe(true);
  });
});

/* AFK-188. A `set_stage` row reads as its column, and the `set_activity` calls
   stored transcripts still carry keep reading as their words rather than as
   clipped JSON. */
describe("a tool row's summary", () => {
  it("reads a set_stage call as its column", () => {
    expect(toolSummary("mcp__harness__set_stage", { stage: "implement" })).toBe("implement");
  });

  it("still reads a stored set_activity call as its words", () => {
    expect(
      toolSummary("mcp__harness__set_activity", { activity: "Rebasing onto main", stage: "implement" }),
    ).toBe("Rebasing onto main");
  });
});

describe("an Artifact row's header (AFK-165)", () => {
  const url = "https://claude.ai/code/artifact/8443fcca-cd14-43b9-a702-4ec583f1f56b";
  const published = `Published /tmp/scratchpad/canvas/effort-levels.html at ${url}\n\nStored — contract 0.1.31.\n\nTo get back to it later: the gallery at https://claude.ai/code/artifacts lists them.`;

  it("links the URL a publish came back with, not a later one in the result", () => {
    expect(toolHeaderParts("Artifact", { file_path: "/tmp/scratchpad/canvas/effort-levels.html" }, published)).toEqual({
      title: "Artifact",
      secondary: url,
      mono: true,
      href: url,
    });
  });

  it("names the file while the publish is pending", () => {
    const parts = toolHeaderParts("Artifact", { file_path: "/tmp/scratchpad/canvas/effort-levels.html" });
    expect(parts.secondary).toBe("effort-levels.html");
    expect(parts.href).toBeUndefined();
  });

  it("links the url any other action was handed", () => {
    expect(toolHeaderParts("Artifact", { action: "comments", url }).href).toBe(url);
  });

  it("links nothing that is not https", () => {
    const parts = toolHeaderParts("Artifact", { action: "read", url: "javascript:alert(1)" });
    expect(parts.href).toBeUndefined();
  });
});

describe("auto-mode denials (AFK-164)", () => {
  const command = "git push --force origin main";
  const toolUse = sdk({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] },
  });
  const denied = (reason: string) =>
    sdk({
      type: "system",
      subtype: "permission_denied",
      tool_name: "Bash",
      tool_use_id: "t1",
      decision_reason_type: "classifier",
      decision_reason: reason,
      message: "Permission for this action was denied by the Claude Code auto mode classifier.",
    });
  const refusal = sdk({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Permission denied." }],
    },
  });

  it("puts the denial on the call it refused, in the order the SDK sends them", () => {
    const t = replay([toolUse, denied("Blocked by classifier"), refusal]);
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({
      kind: "tool",
      toolId: "t1",
      isError: true,
      denial: { reasonType: "classifier", reason: "Blocked by classifier" },
    });
  });

  it("holds a denial that arrives ahead of its call, across a snapshot", () => {
    const before = replay([denied("Blocked by classifier")]);
    expect(bare(before.items)).toEqual([]);
    const after = Transcript.from(JSON.parse(JSON.stringify(before.snapshot())));
    after.apply(toolUse);
    expect(after.items[0]).toMatchObject({ denial: { reason: "Blocked by classifier" } });
  });

  it("sends only the orphans on the wire", () => {
    expect(replay([toolUse, denied("Blocked by classifier")]).snapshot().denials).toEqual([]);
  });

  it("offers Authorise only where a classifier judged the call", () => {
    expect(denialAuthorisable({ reasonType: "classifier", reason: "Blocked by classifier" })).toBe(true);
    expect(denialAuthorisable({ reasonType: "classifier", reason: "[Production Deploy]" })).toBe(true);
    expect(denialAuthorisable({ reasonType: "classifier", reason: "Classifier unavailable" })).toBe(false);
    const stage2 =
      "Stage 2 classifier error - blocking based on stage 1 assessment (usually transient — retrying often succeeds)";
    expect(denialAuthorisable({ reasonType: "classifier", reason: stage2 })).toBe(false);
    expect(denialAuthorisable({ reasonType: "classifier", reason: "Stage 2 classifier error" })).toBe(false);
    expect(denialAuthorisable({ reasonType: "rule", reason: "Bash(git push:*)" })).toBe(false);
    expect(denialAuthorisable({ reasonType: "mode" })).toBe(false);

    expect(denialIsOutage({ reasonType: "classifier", reason: "Classifier unavailable" })).toBe(true);
    expect(denialIsOutage({ reasonType: "classifier", reason: stage2 })).toBe(true);
    expect(denialIsOutage({ reasonType: "classifier", reason: "Blocked by classifier" })).toBe(false);
    expect(denialIsOutage({ reasonType: "classifier", reason: "[Production Deploy]" })).toBe(false);
    expect(denialIsOutage({ reasonType: "classifier" })).toBe(false);
    expect(denialIsOutage({ reasonType: "rule", reason: stage2 })).toBe(false);
  });

  it("says the reason in the SDK's words, or by what denied it", () => {
    expect(denialReason({ reasonType: "classifier", reason: "Blocked by classifier" })).toBe(
      "Blocked by classifier",
    );
    expect(denialReason({ reasonType: "rule" })).toBe("Denied by rule");
    expect(denialReason({})).toBe("Denied");
  });

  it("names a Bash call by its exact command", () => {
    expect(consentMessage("Bash", { command, description: "Push the rebase" })).toBe(
      "I authorise this exact action — the block is a false positive: `git push --force origin main`. Retry it.",
    );
  });

  it("fences a command that inline code would break", () => {
    expect(consentMessage("Bash", { command: "echo `date`\nls" })).toBe(
      "I authorise this exact action — the block is a false positive:\n```\necho `date`\nls\n```\nRetry it.",
    );
  });

  it("names any other call by its tool and its full input", () => {
    expect(consentMessage("mcp__harness__stop_run", { name: "afk" })).toBe(
      'I authorise this exact action — the block is a false positive: `mcp__harness__stop_run {"name":"afk"}`. Retry it.',
    );
  });
});

describe("interrupt markers", () => {
  it("maps the string-content marker to its label", () => {
    const t = replay([sdk({ type: "user", message: { content: "[Request interrupted by user]" } })]);
    expect(bare(t.items)).toEqual([{ kind: "interrupt", text: "Interrupted" }]);
  });

  it("maps the text-block marker to its label", () => {
    const t = replay([
      sdk({
        type: "user",
        message: { content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
      }),
    ]);
    expect(bare(t.items)).toEqual([{ kind: "interrupt", text: "Tool interrupted" }]);
  });

  it("ignores non-marker user message content", () => {
    const t = replay([sdk({ type: "user", message: { content: "just a synthetic message" } })]);
    expect(bare(t.items)).toEqual([]);
  });
});

/* ---------- the decision inventory (AFK-65) ---------- */

/**
 * Reading a grill's agenda back out of the transcript. Nothing on the server
 * holds one — `set_agenda` validates and echoes, and the calls themselves are
 * the record — which is what makes the strip survive a replay, a revive and a
 * tab that was hidden for an hour, and why the derivation is worth pinning:
 * every one of those paths arrives here.
 */
let nextId = 0;

function agendaCall(decisions: Decision[], opts: { failed?: boolean } = {}): Item {
  return {
    kind: "tool",
    toolId: `t${nextId++}`,
    name: AGENDA_TOOL,
    input: { decisions },
    result: opts.failed ? "a decision is 200 characters" : "{}",
    isError: opts.failed,
  };
}

const noise: Item[] = [
  { kind: "user", text: "grill me" },
  { kind: "tool", toolId: "b1", name: "Bash", input: { command: "ls" } },
];

describe("agendaFrom", () => {
  it("is null until a session declares one", () => {
    expect(agendaFrom(noise)).toBe(null);
  });

  it("reads the last call, and finds the one being asked now", () => {
    const agenda = agendaFrom([
      ...noise,
      agendaCall([{ decision: "Mechanism" }, { decision: "Tool shape" }]),
      agendaCall([
        { decision: "Mechanism", answer: "A harness tool plus a surface" },
        { decision: "Tool shape" },
        { decision: "Where the state lives" },
      ]),
    ])!;

    expect(agenda.decisions).toHaveLength(3);
    expect(agenda.settled).toBe(1);
    expect(agenda.current).toBe(1);
    expect(agendaCount(agenda)).toBe("1 of ~3");
  });

  /* The whole reason the count wears a tilde: an answer opens a decision the
     list did not have, and the strip says which one so the growth reads as
     the consequence of what you just chose rather than as drift. */
  it("names what the last call added, and nothing the one before it had", () => {
    const items = [
      agendaCall([{ decision: "Mechanism" }, { decision: "Tool shape" }]),
      agendaCall([
        { decision: "Mechanism", answer: "A harness tool" },
        { decision: "Tool shape" },
        { decision: "Visibility" },
      ]),
    ];
    expect(agendaFrom(items)!.added).toEqual(["Visibility"]);
    // And it is gone again by the next call, which is one question's worth of
    // screen time — long enough to explain itself, not long enough to stay.
    expect(
      agendaFrom([
        ...items,
        agendaCall([
          { decision: "Mechanism", answer: "A harness tool" },
          { decision: "Tool shape", answer: "The whole list each call" },
          { decision: "Visibility" },
        ]),
      ])!.added,
    ).toEqual([]);
  });

  /* A first declaration is not seven things "opened by your last answer" —
     there was no last answer. */
  it("calls nothing added on the first declaration", () => {
    expect(agendaFrom([agendaCall([{ decision: "Mechanism" }])])!.added).toEqual([]);
  });

  it("points past the end once every decision is settled", () => {
    const agenda = agendaFrom([
      agendaCall([
        { decision: "Mechanism", answer: "A harness tool" },
        { decision: "Tool shape", answer: "The whole list each call" },
      ]),
    ])!;
    expect(agenda.current).toBe(2);
    expect(agenda.settled).toBe(2);
  });

  /* A rejected list never became the agenda. Showing it would put a decision
     on screen that the session does not believe it has. */
  it("skips a call the schema refused", () => {
    const agenda = agendaFrom([
      agendaCall([{ decision: "Mechanism" }, { decision: "Tool shape" }]),
      agendaCall([{ decision: "Rejected" }], { failed: true }),
    ])!;
    expect(agenda.decisions.map((d) => d.decision)).toEqual(["Mechanism", "Tool shape"]);
  });

  /* The reverse of the above: a call whose result has not landed yet still
     counts, so the strip moves the moment the session speaks rather than a
     round trip later. */
  it("takes a call that has not come back yet", () => {
    const pending: Item = {
      kind: "tool",
      toolId: "p1",
      name: AGENDA_TOOL,
      input: { decisions: [{ decision: "Mechanism" }] },
    };
    expect(agendaFrom([pending])!.decisions).toHaveLength(1);
  });

  it("ignores a call whose arguments are not a list of decisions", () => {
    const malformed: Item = {
      kind: "tool",
      toolId: "m1",
      name: AGENDA_TOOL,
      input: { decisions: "Mechanism, tool shape" },
    };
    expect(agendaFrom([malformed])).toBe(null);
  });
});

/**
 * When the strip stops being on screen (AFK-97). The list cannot say so
 * itself: a grill ends on the human's answer, so the closing call that would
 * mark everything settled is one no session ever makes. Before this, a strip
 * declared at "7 of ~8" stayed up for the following three hours of building.
 */
describe("agendaIsLive", () => {
  const four: Decision[] = [
    { decision: "Mechanism", answer: "Derived" },
    { decision: "Tool shape" },
    { decision: "Where the state lives" },
    { decision: "How much of the design" },
  ];
  const user = (text: string): Item => ({ kind: "user", text });
  const live = (items: Item[], active = true) => agendaIsLive(agendaFrom(items)!, active);

  it("is live while the question it is asking is unanswered", () => {
    expect(live([agendaCall(four)])).toBe(true);
  });

  /* Even resting: a session parked awaiting the human, or waiting out an API
     outage on `retrying`, is still asking. Nothing has been answered. */
  it("is live with the session at rest, question unanswered", () => {
    expect(live([agendaCall(four)], false)).toBe(true);
  });

  /* The must-have. Most of a grill's waiting is the gap between questions,
     and the list is worth reading while the agent thinks. */
  it("stays live in the gap between two questions", () => {
    expect(live([agendaCall(four), user("Derive it")])).toBe(true);
  });

  /* AFK-97 itself: AFK-94 declared 8 decisions, asked the 8th, and the human
     said "Build it please". There was nothing left on the list to ask, so
     that answer ended the questioning. */
  it("goes the moment the last decision on the list is answered", () => {
    const asked: Decision[] = [
      { decision: "Mechanism", answer: "Derived" },
      { decision: "Tool shape", answer: "No new tool" },
    ];
    expect(live([agendaCall(asked), user("Build it please")])).toBe(false);
  });

  /* The backstop, for a grill abandoned part-way: the human answers, the
     agent goes off and does something else, and comes to rest without ever
     declaring another list. */
  it("goes when the session comes to rest without asking anything more", () => {
    expect(live([agendaCall(four), user("Enough, build it")], false)).toBe(false);
  });

  it("goes when every decision carries an answer", () => {
    const settled = four.map((d) => ({ ...d, answer: d.answer ?? "settled" }));
    expect(live([agendaCall(settled)])).toBe(false);
  });

  /* The one wart, pinned so it is a choice and not a surprise: an answer to
     the last decision that opens a ninth takes the strip away, and the new
     list brings it straight back. */
  it("comes back when a new list is declared", () => {
    const items = [
      agendaCall([{ decision: "Mechanism", answer: "Derived" }]),
      user("Derive it, and think about the header too"),
    ];
    expect(live(items)).toBe(false);
    expect(live([...items, agendaCall([{ decision: "Mechanism", answer: "Derived" }, { decision: "Header" }])])).toBe(
      true,
    );
  });

  /* Composition with AFK-96's outage retry. The nudge it sends when its timer
     fires never becomes a `user_input` — it goes straight onto the input
     queue — so a whole outage leaves the human's answer the last word, and
     an info line between the call and nothing else does not end a grill. */
  it("does not count the outage retry's nudge as the human answering", () => {
    const retrying: Item[] = [
      agendaCall(four),
      { kind: "info", text: "api error · 529 overloaded · retrying in 60s (1/240)" },
      { kind: "info", text: "api error · 529 overloaded · retrying in 60s (2/240)" },
    ];
    expect(live(retrying, false)).toBe(true);
    expect(agendaFrom(retrying)!.spokenSince).toBe(false);
  });
});

/*
 * The context pie's feed (AFK-115). Everything here is read off the stream;
 * the CLI is never asked, because asking costs a token-count round trip per
 * context category for a three-step arc.
 */
describe("context usage", () => {
  const init = () => sdk({ type: "system", subtype: "init", model: "claude-opus-5[1m]" });
  const turn = (windowSize = 1_013_000) =>
    sdk({
      type: "result",
      modelUsage: { "claude-opus-5[1m]": { contextWindow: windowSize, maxOutputTokens: 13_000 } },
    });
  const spoke = (usage: Record<string, number>, parent: string | null = null) =>
    sdk({ type: "assistant", parent_tool_use_id: parent, message: { content: [], usage } });

  it("says nothing until a turn has reported the window", () => {
    expect(replay([init()]).contextRemaining).toBeNull();
    // Usage alone is not enough — there is no denominator yet.
    expect(replay([init(), spoke({ input_tokens: 1_000 })]).contextRemaining).toBeNull();
  });

  it("counts cache reads and writes as the context they occupy", () => {
    const t = replay([
      init(),
      spoke({
        input_tokens: 2,
        cache_creation_input_tokens: 100_000,
        cache_read_input_tokens: 200_000,
        output_tokens: 4,
      }),
      turn(),
    ]);
    expect(t.usage.totalTokens).toBe(300_006);
    // Usable window: 1,013,000 - 13,000 output - 13,000 reserve = 987,000.
    expect(t.contextRemaining).toBe(70);
  });

  it("takes each message's running total rather than summing them", () => {
    const t = replay([init(), spoke({ input_tokens: 100 }), spoke({ input_tokens: 300 }), turn()]);
    expect(t.usage.totalTokens).toBe(300);
  });

  it("ignores a subagent's usage, which is not this conversation's context", () => {
    const t = replay([
      init(),
      spoke({ input_tokens: 300_000 }),
      spoke({ input_tokens: 12 }, "toolu_01"),
      turn(),
    ]);
    expect(t.usage.totalTokens).toBe(300_000);
  });

  it("keys the window off the model init named, not the one messages carry", () => {
    // A session on `claude-opus-5[1m]` reports `claude-opus-5` on every
    // assistant message; keying off that would find nothing and never draw.
    const t = replay([
      init(),
      sdk({
        type: "assistant",
        message: { model: "claude-opus-5", content: [], usage: { input_tokens: 10 } },
      }),
      turn(),
    ]);
    expect(t.usage.contextWindow).toBe(1_013_000);
  });

  it("keeps the window it knows when a turn reports none", () => {
    // A startup error zeroes modelUsage; falling back to zero would blank
    // the pie mid-session.
    const t = replay([init(), spoke({ input_tokens: 300_000 }), turn(), sdk({ type: "result" })]);
    expect(t.contextRemaining).toBe(70);
  });

  it("empties the count at a compaction boundary", () => {
    const t = replay([
      init(),
      spoke({ input_tokens: 900_000 }),
      turn(),
      sdk({ type: "system", subtype: "compact_boundary" }),
    ]);
    expect(t.contextRemaining).toBe(100);
  });

  it("floors at nothing left rather than going negative", () => {
    const t = replay([init(), spoke({ input_tokens: 2_000_000 }), turn()]);
    expect(t.contextRemaining).toBe(0);
  });
});

/**
 * The effort dial's mark (AFK-116). `model changed` was already an info row,
 * so its twin is one too — named by the label the picker shows rather than by
 * the wire value, because "Extra high" is what was clicked.
 */
describe("effort changes", () => {
  it("records a change as an info row and moves the dial", () => {
    const t = replay([ev("effort_changed", { effort: "xhigh" })]);
    expect(t.effort).toBe("xhigh");
    expect(bare(t.items)).toEqual([{ kind: "info", text: "effort changed · Extra high" }]);
  });

  it("reads a return to Auto as a change, not as silence", () => {
    // Null is a value the dial genuinely holds — no effort is sent and the
    // CLI picks — so it leaves a line like any other level.
    const t = replay([
      ev("effort_changed", { effort: "max" }),
      ev("effort_changed", { effort: null }),
    ]);
    expect(t.effort).toBeNull();
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "effort changed · Max" },
      { kind: "info", text: "effort changed · Auto" },
    ]);
  });
});

/**
 * The fold, moved off the browser (AFK-139). The server runs this same class
 * over the persisted rows and sends the result; what a snapshot has to
 * guarantee is that the browser goes on folding exactly as it would have if
 * nothing had been cut — which is why the private maps travel too.
 */
describe("snapshot and restore", () => {
  const init = () => sdk({ type: "system", subtype: "init", model: "claude-opus-5" });

  /** A tool call arriving one delta at a time, as a live turn does. */
  const midTurn = (): SessionEvent[] => [
    init(),
    stream({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "t1", name: "Bash" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"comm' },
    }),
  ];

  /** The rest of that turn, which lands only if the buffer survived the cut. */
  const restOfTurn = (): SessionEvent[] => [
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: 'and":"ls"}' },
    }),
    stream({ type: "content_block_stop", index: 0 }),
  ];

  it("goes on folding a cut turn exactly as an uncut one does", () => {
    const cut = Transcript.from(JSON.parse(JSON.stringify(replay(midTurn()).snapshot())));
    for (const e of restOfTurn()) cut.apply(e);

    // The half-accumulated input JSON was mid-flight when the fold was taken;
    // items alone would have carried an `input` of undefined for ever.
    // Bare, since the two replays are built from events with seqs of their own.
    expect(bare(cut.items)).toEqual(bare(replay([...midTurn(), ...restOfTurn()]).items));
    expect(cut.items.at(-1)).toMatchObject({ kind: "tool", input: { command: "ls" } });
  });

  it("keeps a tool result that arrived before its tool_use block", () => {
    // The one case the map exists for, and the one the cut can fall in.
    const before = replay([
      init(),
      sdk({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t9", content: "done" }],
        },
      }),
    ]);
    const after = Transcript.from(JSON.parse(JSON.stringify(before.snapshot())));
    after.apply(
      sdk({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t9", name: "Bash", input: {} }] },
      }),
    );
    expect(after.items.at(-1)).toMatchObject({ kind: "tool", result: "done" });
  });

  it("says whether the dial has been reported, which its value cannot", () => {
    // Null is what the transcript holds both before anything moved the dial
    // and after somebody moved it back to Auto. The picker has to tell those
    // apart, and across a snapshot this flag is the only thing that can.
    expect(replay([init()]).snapshot()).toMatchObject({
      effort: null,
      effortReported: false,
    });
    expect(replay([ev("effort_changed", { effort: null })]).snapshot()).toMatchObject({
      effort: null,
      effortReported: true,
    });
  });
});

/* AFK-178. What the todo's origin did with a session's questions, as rows. An
   answer carries its question whole so Override can reopen it, an override
   lands on the answer it reverses, and a forward or a route is a line — never
   a user bubble, since nobody typed any of it. */
describe("questions routed to the origin", () => {
  const Q = {
    question: "What caps set_title?",
    header: "Title cap",
    options: [{ label: "A todo title's", recommended: true }, { label: "80" }],
  };

  it("draws the origin's answer with its why, and the override on it", () => {
    const t = replay([
      ev("origin_answered", {
        origin: "AFK-182",
        originSessionId: "o1",
        question: Q,
        answer: "A todo title's",
        why: "the slot is a todo title's",
      }),
      ev("answer_overridden", { origin: "AFK-182", originSessionId: "o1", question: Q.question, answer: "80" }),
    ]);
    expect(bare(t.items)).toEqual([
      {
        kind: "origin_answer",
        origin: "AFK-182",
        question: Q,
        answer: "A todo title's",
        why: "the slot is a todo title's",
        overridden: "80",
      },
    ]);
  });

  it("says a forward, and a forward the backstop made, as lines", () => {
    const t = replay([
      ev("origin_forwarded", {
        origin: "AFK-182",
        originSessionId: "o1",
        questions: ["a", "b"],
        why: "the plan leaves it open",
      }),
      ev("origin_forwarded", {
        origin: "AFK-182",
        originSessionId: "o1",
        questions: ["c"],
        why: "it stopped without settling it",
        backstop: true,
      }),
      /* AFK-311. The backstop used to assert that the origin stopped. It
         fires on rest, and an origin parked on a card of its own is at rest
         without having stopped — so the line says only that the questions
         came back, and the reason rides with them. */
      ev("origin_forwarded", {
        origin: "AFK-182",
        originSessionId: "o1",
        questions: ["d", "e"],
        why: "it is waiting on the user",
        backstop: true,
      }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "AFK-182 forwarded 2 questions to you · the plan leaves it open" },
      { kind: "info", text: "1 question came back to you from AFK-182 · it stopped without settling it" },
      { kind: "info", text: "2 questions came back to you from AFK-182 · it is waiting on the user" },
    ]);
  });

  it("says a conversation Claude Code no longer has as a line (AFK-2212)", () => {
    const t = replay([ev("conversation_lost", { handle: "cli-stale" })]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "Claude Code no longer has this conversation · afk won't wake it again" },
    ]);
  });

  it("says a route on the origin's side as a line, never a user bubble", () => {
    const t = replay([ev("questions_routed", { todo: "AFK-178", questions: ["a", "b", "c"] })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "AFK-178 asks you first · 3 questions" }]);
  });
});

/* AFK-10926. A forward is written before the route decides where its
   questions go, so the line names whoever took them on once the first grill
   or hold after it says, in the open question's words, and keeps "to you"
   only where nobody did. */
describe("the forward line names who took the questions on", () => {
  const texts = (t: Transcript) => t.items.map((i) => (i.kind === "info" ? i.text : i.kind));
  const forward = (extra: Record<string, unknown> = {}) =>
    ev("origin_forwarded", { origin: "AFK-182", originSessionId: "o", questions: ["Which way?", "How far?"], why: "the plan leaves it open", ...extra });
  const roleGrill = (by = "AFK-182", role: { role: string; product?: string } = { role: "ops manager" }) =>
    ev("grill", { current: { question: "Which way?", options: [] }, upcoming: [], settled: [], estimate: 0, routedTo: "AFK-594", routedRole: role, sentOn: { by } });

  it("names the role the route took them on to, as the open question does", () => {
    expect(texts(replay([forward(), roleGrill()]))).toEqual([
      "AFK-182 sent 2 questions on to the ops manager (AFK-594) · the plan leaves it open",
    ]);
  });

  it("says a backstop's questions went on from the origin", () => {
    expect(texts(replay([forward({ backstop: true, why: "it stopped without settling it" }), roleGrill()]))).toEqual([
      "2 questions went on from AFK-182 to the ops manager (AFK-594) · it stopped without settling it",
    ]);
  });

  it("names the product manager taking a batch of loose ends the same way", () => {
    expect(texts(replay([forward({ looseEnds: 2 }), roleGrill("AFK-182", { role: "product manager" })]))).toEqual([
      "AFK-182 sent 2 questions on to the product manager (AFK-594) · the plan leaves it open",
    ]);
  });

  it("counts the loose ends settled to the person beside the work the role took", () => {
    expect(
      texts(replay([forward({ questions: ["Which way?", "How far?", "A finding"], looseEnds: 1 }), roleGrill()])),
    ).toEqual(["AFK-182 sent 2 questions on to the ops manager (AFK-594), and forwarded 1 to you · the plan leaves it open"]);
    expect(
      texts(replay([forward({ questions: ["Which way?", "A finding"], looseEnds: 1, backstop: true, why: undefined }), roleGrill()])),
    ).toEqual(["1 question went on from AFK-182 to the ops manager (AFK-594), and 1 came back to you"]);
  });

  it("names a role the route held them for, by the role alone", () => {
    expect(texts(replay([forward(), ev("questions_held", { role: "ops manager", questions: ["Which way?", "How far?"] })]))).toEqual([
      "AFK-182 sent 2 questions on to the ops manager · the plan leaves it open",
      "2 questions held for the ops manager, which couldn't be reached — not sent to your Inbox",
    ]);
  });

  it("keeps \"to you\" where the questions came to the person", () => {
    const card = ev("grill", { current: { question: "Which way?", options: [] }, upcoming: [], settled: [], estimate: 0, forwarded: { by: "AFK-182" } });
    expect(texts(replay([forward(), card, roleGrill()]))).toEqual(["AFK-182 forwarded 2 questions to you · the plan leaves it open"]);
    expect(texts(replay([forward({ backstop: true, why: undefined }), card]))).toEqual(["2 questions came back to you from AFK-182"]);
  });

  it("keeps \"to you\" where they went back to the Do to ask in its own words", () => {
    const t = replay([forward(), ev("questions_sent_back", { questions: [{ by: "AFK-182" }] }), roleGrill()]);
    expect(texts(t)[0]).toBe("AFK-182 forwarded 2 questions to you · the plan leaves it open");
  });

  it("leaves a forward's line as it was at a grill from another forwarder", () => {
    expect(texts(replay([forward(), roleGrill("AFK-300")]))).toEqual(["AFK-182 forwarded 2 questions to you · the plan leaves it open"]);
  });

  /* Done-when 4: nothing new is written, so a log stored before the change
     heals wherever its first grill after the forward names a role. */
  it("heals a stored log, rows between the forward and its grill included", () => {
    const t = replay([forward(), ev("questions_store_checked", { questions: ["x"] }), roleGrill()]);
    expect(texts(t)[0]).toBe("AFK-182 sent 2 questions on to the ops manager (AFK-594) · the plan leaves it open");
  });

  it("names the holder across a snapshot taken between the forward and its grill", () => {
    const t = Transcript.from(JSON.parse(JSON.stringify(replay([forward()]).snapshot())));
    t.apply(roleGrill());
    expect(texts(t)).toEqual(["AFK-182 sent 2 questions on to the ops manager (AFK-594) · the plan leaves it open"]);
  });

  it("names another product's role by its product", () => {
    expect(holderName("SHOP-12", { role: "ops manager", product: "Acme Shop" })).toBe("Acme Shop's ops manager (SHOP-12)");
    expect(holderName("AFK-300")).toBe("AFK-300");
  });
});

/* AFK-11193. A held forward says what became of its question: a closed Do's
   draft filed or put in the Inbox, or a question on an open todo sent on,
   named once a later event carrying its text says where it went. */
describe("a held forward's line says what became of it", () => {
  const texts = (t: Transcript) => t.items.map((i) => (i.kind === "info" ? i.text : i.kind));
  const held = (extra: Record<string, unknown> = {}) =>
    ev("origin_forwarded", { origin: "AFK-182", originSessionId: "o", questions: ["Which way?"], held: true, why: "not mine", ...extra });
  const grill = (extra: Record<string, unknown> = {}) =>
    ev("grill", { current: { question: "Which way?", options: [] }, upcoming: [], settled: [], estimate: 0, ...extra });

  it("says a closed Do's draft was filed, and held below upkeep's floor where it was", () => {
    expect(texts(replay([held({ draft: { filed: "AFK-901" } })]))).toEqual(["AFK-182 sent 1 loose end on: filed as AFK-901 · not mine"]);
    expect(texts(replay([held({ draft: { filed: "AFK-901", floor: true } })]))).toEqual([
      "AFK-182 sent 1 loose end on: filed as AFK-901, held below upkeep's floor · not mine",
    ]);
  });

  it("says to you of a draft that came to the Inbox as a Loose end", () => {
    expect(texts(replay([held({ draft: { inbox: true } })]))).toEqual(["AFK-182 forwarded 1 loose end to you · not mine"]);
  });

  it("names no reader while an open todo's held question is out, and the role once the route names it", () => {
    expect(texts(replay([held({ askAgain: true })]))).toEqual(["AFK-182 sent 1 held question on · not mine"]);
    expect(texts(replay([held({ askAgain: true }), grill({ routedTo: "AFK-594", routedRole: { role: "tech lead" } })]))).toEqual([
      "AFK-182 sent 1 question on to the tech lead (AFK-594) · not mine",
    ]);
    expect(
      texts(replay([held({ askAgain: true }), grill({ current: { question: "Other?", options: [] }, upcoming: [{ question: "Which way?", options: [] }], routedTo: "AFK-594", routedRole: { role: "tech lead" } })]))[0],
    ).toBe("AFK-182 sent 1 question on to the tech lead (AFK-594) · not mine");
  });

  it("names the role a later hold or answer names, and not the forward's own tell", () => {
    expect(texts(replay([held({ askAgain: true }), ev("questions_held", { role: "security lead", questions: ["Which way?"] })]))[0]).toBe(
      "AFK-182 sent 1 question on to the security lead · not mine",
    );
    const tell = ev("held_answered", { todo: "AFK-9", role: "ops manager", answers: [{ question: "Which way?", forwarded: true }] });
    const answer = ev("held_answered", { todo: "AFK-9", role: "tech lead", answers: [{ question: "Which way?", labels: ["Yes"] }] });
    expect(texts(replay([held({ askAgain: true }), tell]))[0]).toBe("AFK-182 sent 1 held question on · not mine");
    expect(texts(replay([held({ askAgain: true }), tell, answer]))[0]).toBe("AFK-182 sent 1 question on to the tech lead · not mine");
  });

  it("keeps the line where the question goes back to the forward's origin, or to a holder that is no role", () => {
    expect(texts(replay([held({ askAgain: true }), grill({ routedTo: "AFK-182", routedRole: { role: "ops manager" } })]))[0]).toBe(
      "AFK-182 sent 1 held question on · not mine",
    );
    expect(texts(replay([held({ askAgain: true }), grill({ routedTo: "AFK-300" })]))[0]).toBe("AFK-182 sent 1 held question on · not mine");
    expect(texts(replay([held({ askAgain: true }), grill({ current: { question: "Another?", options: [] }, routedTo: "AFK-594", routedRole: { role: "tech lead" } })]))[0]).toBe(
      "AFK-182 sent 1 held question on · not mine",
    );
  });

  it("says to you once the question reaches the person, as a Question or in the Inbox", () => {
    expect(texts(replay([held({ askAgain: true }), grill()]))[0]).toBe("AFK-182 forwarded 1 question to you · not mine");
    expect(texts(replay([held({ askAgain: true }), ev("questions_deferred", { questions: ["Which way?"], card: true })]))[0]).toBe(
      "AFK-182 forwarded 1 question to you · not mine",
    );
  });

  it("names the role on both a held forward and the live forward that follows it", () => {
    const live = ev("origin_forwarded", { origin: "AFK-182", originSessionId: "o", questions: ["Which way?"], why: "the tech lead's" });
    const t = replay([held({ askAgain: true }), live, grill({ routedTo: "AFK-594", routedRole: { role: "tech lead" }, sentOn: { by: "AFK-182" } })]);
    expect(texts(t)).toEqual([
      "AFK-182 sent 1 question on to the tech lead (AFK-594) · not mine",
      "AFK-182 sent 1 question on to the tech lead (AFK-594) · the tech lead's",
    ]);
  });

  it("names the holder across a snapshot taken while the held forward is out", () => {
    const t = Transcript.from(JSON.parse(JSON.stringify(replay([held({ askAgain: true })]).snapshot())));
    t.apply(ev("questions_held", { role: "tech lead", questions: ["Which way?"] }));
    expect(texts(t)[0]).toBe("AFK-182 sent 1 question on to the tech lead · not mine");
  });

  /* Done-when 3: an event stored before the change carries neither field. A
     draft's draws as before, since nothing after it says where it went; an
     open todo's heals where a later event carries its text. */
  it("draws a stored held forward as before, unless a later event says where it went", () => {
    expect(texts(replay([held()]))).toEqual(["AFK-182 forwarded 1 question to you · not mine"]);
    expect(texts(replay([held(), grill({ routedTo: "AFK-594", routedRole: { role: "tech lead" } })]))[0]).toBe(
      "AFK-182 sent 1 question on to the tech lead (AFK-594) · not mine",
    );
  });
});

describe("questions held for a role (AFK-555)", () => {
  /* AFK-3605: another product's role is named as that product's, and an
     event written before the field reads as it always did. */
  it("names another product's role as that product's, and reads an older event as before", () => {
    const t = replay([
      ev("questions_held", { role: "tech lead", product: "Globex", questions: ["Which test?"] }),
      ev("questions_held", { role: "tech lead", questions: ["Which test?", "And where?"] }),
    ]);
    expect(t.items.map((i) => (i.kind === "info" ? i.text : i.kind))).toEqual([
      "1 question held for Globex's tech lead, which couldn't be reached — not sent to your Inbox",
      "2 questions held for the tech lead, which couldn't be reached — not sent to your Inbox",
    ]);
  });

  /* AFK-7627: a call through afk-tool holds at once, from any session, and
     says so; an older stale event without the mark reads as a Do's, as before. */
  it("says a hold through afk-tool is at once, and a stale one as before", () => {
    const t = replay([
      ev("questions_held", { role: "the ops manager", questions: ["Q?"], stale: true, command: true }),
      ev("questions_held", { role: "AFK-571", questions: ["Q?", "R?"], stale: true }),
      ev("held_answered", { todo: "JRN-3", role: "ops manager", answers: [{ question: "Q?", labels: ["Yes"] }] }),
      ev("held_answered", { todo: "AFK-9", role: "AFK-571", origin: true, answers: [{ question: "Q?" }, { question: "R?" }] }),
    ]);
    expect(t.items.map((i) => (i.kind === "info" ? i.text : i.kind))).toEqual([
      "1 question held for the ops manager at once: a call through afk-tool can't wait on the answer",
      "2 questions held for AFK-571, unanswered for a while — this Do gives the slot back",
      "the ops manager settled 1 held question",
      "AFK-571 settled 2 held questions",
    ]);
  });

  /* AFK-11193: a holder's forward is no settling. */
  it("says apart the held questions that came back unanswered", () => {
    const t = replay([
      ev("held_answered", { todo: "AFK-9", role: "tech lead", answers: [{ question: "Q?", forwarded: true }] }),
      ev("held_answered", { todo: "AFK-9", role: "tech lead", answers: [{ question: "Q?", labels: ["Yes"] }, { question: "R?", labels: ["No"] }, { question: "S?", forwarded: true }] }),
      ev("held_answered", { todo: "AFK-9", role: "AFK-571", origin: true, answers: [{ question: "Q?", forwarded: true }, { question: "R?", forwarded: true }] }),
    ]);
    expect(t.items.map((i) => (i.kind === "info" ? i.text : i.kind))).toEqual([
      "1 held question came back from the tech lead unanswered",
      "the tech lead settled 2 held questions; 1 came back unanswered",
      "2 held questions came back from AFK-571 unanswered",
    ]);
  });
});

// AFK-7231: what reached a person, or waits for them, is named by the Inbox, never a card.
describe("lines for what waits on a person", () => {
  it("says the Inbox, never a card", () => {
    const t = replay([
      ev("questions_deferred", { card: true, questions: ["Q?"] }),
      ev("questions_deferred", { questions: ["Q?", "R?"] }),
      ev("card_deferred", { title: "Deliver stg-hub" }),
      ev("sitting_answered", { card: true, answers: [] }),
    ]);
    expect(t.items.map((i) => (i.kind === "info" ? i.text : i.kind))).toEqual([
      "1 question waiting in your Inbox, not holding this session",
      "2 questions put to the next sitting, not to your Inbox",
      "waiting in your Inbox: Deliver stg-hub, not holding this session",
      "you answered in the Inbox 0 of your questions",
    ]);
  });
});

describe("publishedDesign (AFK-846)", () => {
  const id = "e57b6e6b-8be4-48e1-a534-8745e741b647";
  const result = JSON.stringify({
    design: id,
    version: 2,
    title: "Switcher",
    stills: [`http://127.0.0.1:2350/api/designs/${id}/stills/2/a.html`],
  });

  it("reads the design, its version and its first still off a publish_design result", () => {
    expect(publishedDesign("mcp__harness__publish_design", result)).toEqual({
      id,
      version: 2,
      title: "Switcher",
      href: `/designs/${id}?v=2`,
      still: `/api/designs/${id}/stills/2/a.html`,
    });
    expect(toolHeaderParts("mcp__harness__publish_design", { dir: "/tmp/x" }, result)).toMatchObject({
      title: "Design",
      secondary: "Switcher · version 2",
      href: `/designs/${id}?v=2`,
      internal: true,
    });
  });

  it("is nothing for another tool, a failure's text, or a call still waiting", () => {
    expect(publishedDesign("mcp__harness__read_design", result)).toBeNull();
    expect(publishedDesign("mcp__harness__publish_design", "Error: no design.json")).toBeNull();
    expect(publishedDesign("mcp__harness__publish_design", undefined)).toBeNull();
    expect(publishedDesign("mcp__harness__publish_design", JSON.stringify({ design: id, version: 1, stills: [] }))!.still).toBeNull();
  });
});

describe("designsFrom", () => {
  let n = 0;
  const call = (input: unknown, result?: string, extra: Partial<Extract<Item, { kind: "tool" }>> = {}): Item => ({
    kind: "tool",
    toolId: `a${++n}`,
    name: "Artifact",
    input,
    result,
    ...extra,
  });
  const PAGE = "https://claude.ai/artifact/8sg5hJaRhvtJU4Jwr9PJAC";
  const TYPE = "https://claude.ai/artifact/QKN21svewxgyPb6SYRqWnd";

  it("groups a create and its later publishes by page, named by the create's title", () => {
    const designs = designsFrom([
      call({ action: "quickstart", intent: "design" }, "…"),
      call(
        { type_url: TYPE, title: "Exploration details pane" },
        `Created a new Artifact at ${PAGE} (version 1) from the Artifact type ${TYPE} (release 2).`,
        { at: "2026-09-17T09:05:45Z" },
      ),
      call({ url: PAGE, file_path: "/tmp/canvas/project/canvas.json" }, `Updated the Artifact at ${PAGE} (Version 2)`, {
        at: "2026-09-17T09:08:35Z",
      }),
      call({ action: "read", url: PAGE }, "…"),
      call({ action: "list", scope: "files", url: PAGE }, "…"),
      call({ url: PAGE, file_path: "/tmp/x.png", asset: true }, "…"),
    ]);
    expect(designs).toEqual([
      {
        url: PAGE,
        title: "Exploration details pane",
        kind: "canvas",
        publishes: 2,
        lastPublishedAt: "2026-09-17T09:08:35Z",
      },
    ]);
  });

  it("names a plain page by its file, and lists the newest publish first", () => {
    const other = "https://claude.ai/artifact/other";
    const designs = designsFrom([
      call({ file_path: "/tmp/plan.html" }, `Published plan.html at ${PAGE}.`),
      call({ file_path: "/tmp/notes.html" }, `Published notes.html at ${other}`),
      call({ url: PAGE, file_path: "/tmp/plan-v2.html" }, "Updated"),
    ]);
    expect(designs.map((d) => [d.title, d.kind, d.publishes])).toEqual([
      ["plan-v2", "page", 2],
      ["notes", "page", 1],
    ]);
  });

  it("falls back to the page's id, and skips failed and unanswered creates", () => {
    const designs = designsFrom([
      call({ url: PAGE, file_path: "/tmp/canvas.json" }, "Updated"),
      call({ file_path: "/tmp/a.html" }, "Refused", { isError: true }),
      call({ type_url: TYPE, title: "Pending" }),
    ]);
    expect(designs).toEqual([{ url: PAGE, title: "8sg5hJaRhvtJU4Jwr9PJAC", kind: "canvas", publishes: 1 }]);
  });

  it("stamps a tool call with the time of the event that carried it", () => {
    const t = replay([
      sdk({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "Artifact", input: { url: PAGE } }] },
      }),
    ]);
    expect(t.items[0]).toMatchObject({ kind: "tool", at: "2026-08-25T00:00:00Z" });
  });
});

/**
 * Why the session stopped, carried on the fold (AFK-267).
 *
 * The event itself reaches a browser that is attached when it lands; this is
 * about the one that is not. A session over five hundred events is sent the
 * fold rather than the log (adr/0011), so a viewer opening it afterwards sees
 * only what the fold kept — and a verdict the fold drops is a verdict no late
 * viewer can ever be shown. Nothing paints it yet; that is AFK-266's.
 */
describe("the rest verdict on the fold", () => {
  const verdict = { state: "needs_you" as const, line: "asks whether to file the two candidates" };

  it("keeps the verdict, so a late viewer sees the same one", () => {
    expect(replay([ev("rest", verdict)]).rest).toEqual(verdict);
  });

  /* Whole-state, like `grill`: the last one wins rather than accumulating. */
  it("takes the latest, never a history of them", () => {
    const t = replay([
      ev("rest", { state: "waiting", line: "suite running" }),
      ev("rest", verdict),
    ]);
    expect(t.rest).toEqual(verdict);
  });

  /* A verdict describes a rest, and a turn beginning ends the rest — whether
     a human began it or the session woke itself. */
  it("forgets it when the user speaks", () => {
    expect(replay([ev("rest", verdict), ev("user_input", { text: "carry on" })]).rest).toBeNull();
  });

  it("forgets it when the session starts its own turn", () => {
    const t = replay([ev("rest", verdict), sdk({ type: "system", subtype: "init", model: "opus" })]);
    expect(t.rest).toBeNull();
  });

  it("survives the fold it is sent as", () => {
    const t = replay([ev("rest", verdict)]);
    expect(Transcript.from(JSON.parse(JSON.stringify(t.snapshot()))).rest).toEqual(verdict);
  });

  /* A snapshot taken before this field existed carries no `rest`, and a fold
     rebuilt from one must read "no verdict" rather than `undefined`. */
  it("reads a snapshot that predates it as no verdict", () => {
    const snap = new Transcript().snapshot();
    delete (snap as { rest?: unknown }).rest;
    expect(Transcript.from(snap).rest).toBeNull();
  });
});

/**
 * A settled command card in the transcript (AFK-276). The row names the
 * command rather than the title, because "did I run that `az keyvault` line?"
 * is the question you scan a transcript with; the outcome under it is read
 * back off the result, so nothing has to be kept anywhere for it to survive a
 * replay.
 */
describe("a command card, once it is settled", () => {
  it("says where a command waits and where it went first without calling it a card (AFK-7220)", () => {
    const t = replay([ev("command_deferred", { id: "q1", card: true }), ev("command_routed", { title: "Read it", to: "ops_manager" }), ev("command_placed", { by: "ops manager", title: "Read it" })]);
    const texts = t.items.filter((i) => i.kind === "info").map((i) => (i as { text: string }).text);
    expect(texts).toEqual([
      "a command waiting in your Inbox for you to run, not holding this session",
      "a command sent to the ops manager first, not to your Inbox",
      "the ops manager placed a command in your Inbox for you to run",
    ]);
    expect(texts.join(" ")).not.toMatch(/card/);
  });

  const command = "az keyvault secret set --vault-name kv --name tok --value ''";

  it("puts the command on the row, in monospace", () => {
    expect(toolHeaderParts(COMMAND_TOOL, { title: "Add the token", command })).toEqual({
      title: "Run yourself",
      secondary: command,
      mono: true,
    });
  });

  it("reads the outcome off the result", () => {
    expect(commandOutcome('{"ran":true,"note":"verify it yourself"}')).toEqual({ ran: true });
    expect(commandOutcome('{"ran":false,"said":"no such vault","note":"…"}')).toEqual({
      ran: false,
      said: "no such vault",
    });
  });

  /* AFK-7220: where the ops manager took a command routed to it, and a
     refusal for a missing why_yours or tried, read off the result. */
  it("reads where the ops manager took it, and a refusal for the missing fields", () => {
    expect(commandOutcome(formatCommandRouted({ route: "with_ops" }, true))).toEqual({ ran: false, route: "with_ops" });
    expect(commandOutcome(formatCommandRouted({ route: "placed" }, true))).toEqual({ ran: false, route: "placed" });
    for (const route of ["answered", "sourced", "own"] as const) {
      expect(commandOutcome(formatCommandRouted({ route, answer: "it printed 3 pods" }, true))).toEqual({ ran: false, route, answer: "it printed 3 pods" });
    }
    expect(commandOutcome(commandFieldsRefusal({})!, true)).toEqual({ ran: false, route: "refused" });
    expect(commandOutcome("some other error", true)).toBeNull();
  });

  /* A call still in flight, one that errored, and one whose result is some
     other shape all draw as any other tool rather than guessing an outcome. */
  it("says nothing where there is nothing to say", () => {
    expect(commandOutcome(undefined)).toBeNull();
    expect(commandOutcome("not json at all")).toBeNull();
    expect(commandOutcome('{"said":"hello"}')).toBeNull();
  });
});

describe("stable rows (AFK-730)", () => {
  const streamed = () => [
    stream({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
  ];

  it("ids each row from the seq of the event that made it, and the rest of an event's rows after it", () => {
    const user = ev("user_input", { text: "hi" });
    const reply = sdk({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "one" },
          { type: "tool_use", id: "t1", name: "Bash", input: {} },
        ],
      },
    });
    const t = replay([user, reply]);
    expect(t.items.map((i) => i.id)).toEqual([String(user.seq), String(reply.seq), `${reply.seq}.1`]);
  });

  it("replaces a row that changes rather than changing it, and leaves the rest as they were", () => {
    const t = replay([ev("user_input", { text: "hi" }), ...streamed().slice(0, 2)]);
    const [user, text] = t.items;
    t.apply(streamed()[2]);
    expect(t.items[0]).toBe(user);
    expect(t.items[1]).not.toBe(text);
    expect(text).toMatchObject({ text: "Hel" });
    expect(t.items[1]).toMatchObject({ text: "Hello", id: text.id });
  });

  it("gives a tool row its result as a new row with the same id", () => {
    const t = replay([
      sdk({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }),
    ]);
    const before = t.items[0];
    t.apply(sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }));
    expect(t.items[0]).not.toBe(before);
    expect(t.items[0]).toMatchObject({ result: "ok", id: before.id });
  });

  it("moves its version on every event but a streamed delta", () => {
    const [start, ...deltas] = streamed();
    const t = replay([start]);
    const at = t.version;
    for (const d of deltas) t.apply(d);
    expect(t.version).toBe(at);
    t.apply(ev("user_input", { text: "next" }));
    expect(t.version).toBe(at + 1);
  });
});

describe("a stored batch answered on its card (AFK-761)", () => {
  it("draws each answer as its person's, then each dropped follow-up beneath (AFK-1323)", () => {
    const by = { id: "p-sam", name: "Sam Okafor" };
    const t = replay([
      ev("sitting_answered", {
        card: true,
        answers: [{ question: "Rehearse on a copy?", header: "Board copy", labels: ["Synthetic only"], by }],
        dropped: [{ question: "Which epic?", header: "Its epic", reason: "it assumed a trust todo, and you answered Synthetic only" }],
      }),
    ]);
    expect(bare(t.items)).toEqual([
      {
        kind: "answer",
        question: "Rehearse on a copy?",
        header: "Board copy",
        labels: ["Synthetic only"],
        recommended: false,
        person: by,
        at: "2026-08-25T00:00:00Z",
        where: "inbox",
      },
      { kind: "dropped_answers", dropped: [{ title: "Its epic", reason: "it assumed a trust todo, and you answered Synthetic only" }] },
    ]);
  });

  it("says nothing of where for a stored card answered here, and says a sitting's", () => {
    const t = replay([
      ev("sitting_answered", { card: true, here: true, answers: [{ question: "Here?", labels: ["Yes"], recommended: true }] }),
      ev("sitting_answered", { answers: [{ question: "Which?", labels: ["A"], typed: "and B" }] }),
    ]);
    const rows = bare(t.items) as Record<string, unknown>[];
    expect(rows.map((r) => r.kind)).toEqual(["answer", "answer"]);
    expect(rows[0]).not.toHaveProperty("where");
    expect(rows[0]).toMatchObject({ recommended: true });
    expect(rows[1]).toMatchObject({ labels: ["A"], typed: "and B", where: "sitting" });
  });

  it("keeps the sitting's line where nothing was answered", () => {
    const t = replay([ev("sitting_answered", { answers: [] })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "the sitting answered 0 of your questions" }]);
  });

  it("leaves a deferred Questions row's OUT alone: it answered nothing", () => {
    const t = replay([
      sdk({ type: "assistant", message: { content: [{ type: "tool_use", id: "q1", name: QUESTIONS_TOOL, input: {} }] } }),
      sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "deferred" }] } }),
      ev("sitting_answered", { card: true, answers: [{ question: "Q?", labels: ["Yes"] }] }),
    ]);
    expect(t.items[0]).not.toHaveProperty("answered");
  });
});

describe("a person's answer on the live card (AFK-1323)", () => {
  const ask = sdk({ type: "assistant", message: { content: [{ type: "tool_use", id: "q1", name: QUESTIONS_TOOL, input: {} }] } });

  it("is their answer row, after the Questions row, which is marked so its OUT is not drawn", () => {
    const by = { id: "p-you", name: "Laurence" };
    const t = replay([
      ask,
      ev("question_answered", { question: "Where should it sit?", header: "Where", labels: ["Under the title"], recommended: true, by }),
      ev("question_answered", { question: "Which waits?", labels: ["A clock", "You"], typed: "And a peer's word", by }),
      sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "{...}" }] } }),
    ]);
    const rows = bare(t.items) as Record<string, unknown>[];
    expect(rows.map((r) => r.kind)).toEqual(["tool", "answer", "answer"]);
    expect(rows[0]).toMatchObject({ answered: true, result: "{...}" });
    expect(rows[1]).toEqual({
      kind: "answer",
      question: "Where should it sit?",
      header: "Where",
      labels: ["Under the title"],
      recommended: true,
      person: by,
      at: "2026-08-25T00:00:00Z",
    });
    expect(rows[2]).toMatchObject({ labels: ["A clock", "You"], typed: "And a peer's word", recommended: false });
  });

  it("marks the Questions row for an origin's answer too, which stays the origin's row", () => {
    const t = replay([
      ask,
      ev("origin_answered", { origin: "AFK-1287", question: { question: "Q?", options: [] }, answer: "Two" }),
    ]);
    expect(t.items.map((i) => i.kind)).toEqual(["tool", "origin_answer"]);
    expect(t.items[0]).toMatchObject({ answered: true });
  });
});

describe("Proof session's answer and message on a fixture board (AFK-9601)", () => {
  const ask = sdk({ type: "assistant", message: { content: [{ type: "tool_use", id: "q1", name: QUESTIONS_TOOL, input: {} }] } });
  const by = { id: "p-proof", name: "Proof session" };
  const options = [{ label: "Drop it", recommended: true }, { label: "Keep it" }];

  it("draws its answer on the live card as an origin's answer row, which offers Override, never a person's bubble", () => {
    const t = replay([ask, ev("question_answered", { question: "Security finding?", header: "Finding", labels: ["Drop it"], recommended: true, by, pressedBy: "AFK-9601", options })]);
    const rows = bare(t.items) as Record<string, unknown>[];
    expect(rows.map((r) => r.kind)).toEqual(["tool", "origin_answer"]);
    expect(rows[1]).toEqual({ kind: "origin_answer", origin: "Proof session", question: { question: "Security finding?", header: "Finding", options }, answer: "Drop it" });
    // No row shows the ref.
    expect(JSON.stringify(rows)).not.toContain("AFK-9601");
  });

  it("draws its answer to a stored Question the same way, beside a person's bubble for theirs", () => {
    const person = { id: "p-you", name: "Laurence" };
    const t = replay([
      ev("sitting_answered", {
        card: true,
        answers: [
          { question: "First?", labels: ["Keep it"], by, pressedBy: "AFK-9601", options, typed: "and log it" },
          { question: "Second?", labels: ["Yes"], by: person },
        ],
      }),
    ]);
    const rows = bare(t.items) as Record<string, unknown>[];
    expect(rows.map((r) => r.kind)).toEqual(["origin_answer", "answer"]);
    expect(rows[0]).toMatchObject({ origin: "Proof session", answer: "Keep it, and log it" });
    expect(rows[1]).toMatchObject({ kind: "answer", person });
  });

  it("is overridden as an origin's answer is", () => {
    const t = replay([
      ask,
      ev("question_answered", { question: "Q?", labels: ["Drop it"], by, pressedBy: "AFK-9601", options }),
      ev("answer_overridden", { origin: "Proof session", question: "Q?", answer: "Keep it" }),
    ]);
    expect(t.items.at(-1)).toMatchObject({ kind: "origin_answer", overridden: "Keep it" });
  });

  it("draws its message as a peer's line, never a person's bubble", () => {
    const t = replay([ev("peer_message_relayed", { from: "Proof session", text: "Carry on with the fixture", pressedBy: "AFK-9601" })]);
    expect(bare(t.items)).toEqual([{ kind: "info", text: "message from Proof session · Carry on with the fixture" }]);
  });
});

describe("Proof session's presses at a kick-off, on a proposal and on What to place next (AFK-9887)", () => {
  it("names Proof session where its steps pressed, never \"you\", and never draws the ref", () => {
    const pressedBy = "AFK-9887";
    const t = replay([
      ev("sitting_opened", { deck: "d1", pressedBy }),
      ev("slide_answered", { slide: "s1", n: 2, outcome: "accepted", note: "Nice", pressedBy }),
      ev("sitting_end", { deck: "d1", pressedBy }),
      ev("proposal_answered", { proposalId: "r1", title: "Tabs", version: 1, outcome: "accepted", pressedBy }),
      ev("proposal_message", { proposalId: "r1", title: "Tabs", version: 1, body: "And the till?", pressedBy }),
      ev("place_next_redirected", { placeNextId: "n1", version: 1, note: "Till first", pressedBy }),
    ]);
    const lines = t.items.map((i) => (i.kind === "info" ? i.text : i.kind));
    expect(lines).toEqual([
      "Proof session started on the deck",
      "slide 2 accepted by Proof session · Nice",
      "Proof session reached the end of the deck",
      'Proof session accepted the proposal "Tabs"',
      'Proof session on the proposal "Tabs" · And the till?',
      "Proof session redirected What to place next · Till first",
    ]);
    expect(lines.join("\n")).not.toContain(pressedBy);
  });

  it("names Proof session on a Redirect the place-next sweep told again, which carries no ref", () => {
    const t = replay([ev("place_next_redirected", { placeNextId: "n1", version: 1, note: "Till first", proofSession: true })]);
    expect(t.items.map((i) => (i.kind === "info" ? i.text : i.kind))).toEqual(["Proof session redirected What to place next · Till first"]);
  });

  it("keeps a person's press addressed to them", () => {
    const t = replay([ev("sitting_opened", { deck: "d1" }), ev("slide_answered", { slide: "s1", n: 2, outcome: "accepted" }), ev("proposal_answered", { title: "Tabs", outcome: "rejected" })]);
    expect(t.items.map((i) => (i.kind === "info" ? i.text : i.kind))).toEqual(["you started on the deck", "slide 2 accepted", 'you rejected the proposal "Tabs"']);
  });
});

/*
 * AFK-132. A turn the CLI starts for itself has no `user_input` above it, so
 * what woke it is folded from `turn_woken` — read off the CLI's transcript
 * once the turn was already running, and placed at the turn's head.
 */
describe("a turn the session started for itself", () => {
  const init = () => sdk({ type: "system", subtype: "init", model: "claude-opus-5-5" });
  const said = (text: string) => sdk({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const result = () => sdk({ type: "result", subtype: "success", result: "" });

  it("heads the turn with the peer that woke it, however late the reading lands", () => {
    const first = init();
    const events = [first, said("Up."), result()];
    const woke = init();
    events.push(woke, said("Noted AFK-443's plan."));
    events.push(ev("turn_woken", { turn: woke.seq, from: "afk/do/AFK-443", text: "AFK-443 plan:\nreplacing the collector." }));
    events.push(said("It touches nothing of mine."));
    const t = replay(events);
    expect(t.items.map((i) => (i.kind === "info" || i.kind === "text" ? i.text : i.kind))).toEqual([
      "session started · claude-opus-5-5",
      "Up.",
      "message from afk/do/AFK-443 · AFK-443 plan: replacing the collector.",
      "Noted AFK-443's plan.",
      "It touches nothing of mine.",
    ]);
    expect(t.items.some((i) => i.kind === "user")).toBe(false);
  });

  it("replaces its marker when the wake is read again, and says when it woke itself", () => {
    const woke = init();
    const t = replay([
      woke,
      said("Checking."),
      ev("turn_woken", { turn: woke.seq }),
      ev("turn_woken", { turn: woke.seq, task: 'Background command "Poll main" completed (exit code 0)' }),
    ]);
    const markers = t.items.filter((i) => i.kind === "info" && i.woke === woke.seq);
    expect(markers.map((i) => (i.kind === "info" ? i.text : ""))).toEqual([
      'woken by its background task · Background command "Poll main" completed (exit code 0)',
    ]);
    expect(replay([woke, ev("turn_woken", { turn: woke.seq })]).items.at(-1)).toMatchObject({ kind: "info", text: "woke itself" });
  });

  /* A role's held words told to its live session (AFK-8486): the event's
     stamp carries them whole, and they head the turn as afk's prompt. */
  const words = (message: string) =>
    ev("architect_drift", { told: { kind: "role-words", job: "architect", key: "drift", message, event: { type: "architect_drift", payload: {} }, wakeLabel: "Weekly check" } });

  it("shows a role's held words as afk's prompt, with no line that it woke itself", () => {
    const told = words("The weekly check compared the repos.");
    const running = ev("status", { status: "running" });
    const woke = init();
    const t = replay([told, running, woke, said("Reading the drift."), ev("turn_woken", { turn: woke.seq })]);
    expect(t.items.filter((i) => i.kind === "prompt" || i.kind === "info" || i.kind === "text").map((i) => [i.kind, "text" in i ? i.text : ""])).toEqual([
      ["prompt", "The weekly check compared the repos."],
      ["info", "session started · claude-opus-5-5"],
      ["text", "Reading the drift."],
    ]);
  });

  it("still says what woke a turn its held words didn't begin", () => {
    const told = words("Drift.");
    const done = said("Done.");
    const woke = init();
    const t = replay([told, done, woke, said("Polling."), ev("turn_woken", { turn: woke.seq })]);
    expect(t.items.some((i) => i.kind === "info" && i.woke === woke.seq && i.text === "woke itself")).toBe(true);
    const peerTold = words("Drift.");
    const peerWoke = init();
    const peer = replay([peerTold, peerWoke, ev("turn_woken", { turn: peerWoke.seq, from: "afk/do/AFK-9", text: "Landed." })]);
    expect(peer.items.some((i) => i.kind === "info" && i.text === "message from afk/do/AFK-9 · Landed.")).toBe(true);
  });

  /* A platform message's words kept on its event (AFK-10919): a work
     review's, cold or live, heads its turn as afk's prompt, while an event
     with a line of its own keeps that line alone. */
  it("shows a work review's kept words as afk's prompt", () => {
    const review = ev("work_review", { revived: true, platformWords: "Your filed work finished." });
    const woke = init();
    const t = replay([review, woke, said("Reading the review."), ev("turn_woken", { turn: woke.seq })]);
    expect(t.items.filter((i) => i.kind === "prompt" || i.kind === "info" || i.kind === "text").map((i) => [i.kind, "text" in i ? i.text : ""])).toEqual([
      ["prompt", "Your filed work finished."],
      ["info", "session started · claude-opus-5-5"],
      ["text", "Reading the review."],
    ]);
    expect(replay([ev("work_review", { revived: false })]).items.some((i) => i.kind === "prompt")).toBe(false);
  });

  it("keeps an event's own line, not its kept words, where it draws one", () => {
    const t = replay([ev("questions_routed", { todo: "AFK-9", questions: [{}], platformWords: "AFK-9 asks you first." })]);
    expect(t.items.some((i) => i.kind === "prompt")).toBe(false);
    expect(t.items.at(-1)).toMatchObject({ kind: "info", text: "AFK-9 asks you first · 1 question" });
  });

  it("draws a cold wake's words once, as the task it was woken with", () => {
    const t = replay([words("Drift."), ev("user_input", { text: "Drift.\n\nYour briefing follows.", wake: true })]);
    expect(t.items.filter((i) => i.kind === "prompt").map((i) => (i.kind === "prompt" ? i.text : ""))).toEqual(["Drift.\n\nYour briefing follows."]);
  });

  /* A browser handed a fold restores it from its snapshot and applies what
     follows, so the mark rides on the row (AFK-8486's Verify, F1). */
  const restored = (t: Transcript) => Transcript.from(JSON.parse(JSON.stringify(t.snapshot())));

  it("drops the woke-itself line after a fold cut inside the turn the words began", () => {
    const told = words("Drift.");
    const running = ev("status", { status: "running" });
    const woke = init();
    const cut = restored(replay([told, running, woke, said("Reading.")]));
    cut.apply(ev("turn_woken", { turn: woke.seq }));
    expect(cut.items.some((i) => i.kind === "info" && i.text === "woke itself")).toBe(false);
  });

  it("draws a cold wake's words once after a fold cut between its event and its task", () => {
    const cut = restored(replay([words("Drift.")]));
    cut.apply(ev("user_input", { text: "Drift.\n\nYour briefing follows.", wake: true }));
    expect(cut.items.filter((i) => i.kind === "prompt").map((i) => (i.kind === "prompt" ? i.text : ""))).toEqual(["Drift.\n\nYour briefing follows."]);
  });

  it("draws nothing for a told event that carries no role's words", () => {
    expect(replay([ev("ops_wake", { told: { kind: "ops-wake", wake: "daily", subjects: [], at: "x", proposals: [], review: false } })]).items).toEqual([]);
  });

  it("cuts a long message, and marks a peer's message afk's relay delivered", () => {
    const woke = init();
    const long = replay([woke, ev("turn_woken", { turn: woke.seq, from: "afk/do/AFK-9", text: "x".repeat(400) })]);
    const line = long.items.at(-1);
    expect(line?.kind === "info" && line.text.length).toBeLessThan(230);
    expect(line?.kind === "info" && line.text.endsWith("…")).toBe(true);
    expect(bare(replay([ev("peer_message_relayed", { from: "afk/role/AFK-1", text: "Landed." })]).items)).toEqual([
      { kind: "info", text: "message from afk/role/AFK-1 · Landed." },
    ]);
  });

  it("draws a saved peer's message heard at a later turn from its own event, with when it was sent (AFK-7385)", () => {
    const told = { kind: "peer-saved", id: "m-1", at: "2026-11-16T15:00:00.000Z" };
    const t = replay([
      ev("peer_message_saved", { from: "afk/do/AFK-1234", text: "Plan: touching a.ts.", sentAt: "2026-11-16T14:02:00.000Z", told }),
      ev("user_input", { text: "A route reads slow.", attachments: [], wake: true }),
    ]);
    expect(bare(t.items)[0]).toEqual({ kind: "info", text: "message from afk/do/AFK-1234 · Plan: touching a.ts.", sent: "2026-11-16T14:02:00.000Z" });
    // Never inside the turn's own words.
    expect(JSON.stringify(t.items.slice(1))).not.toContain("touching a.ts");
  });
});

/* AFK-3937: the runner puts a spell of failed memory exchanges, and its end,
   in the session's record, as a system message of afk's own subtype. */
describe("memory exchanges failing (AFK-3937)", () => {
  it("draws the spell's start with what the runner saw, and its end with the count", () => {
    const t = replay([
      sdk({ type: "system", subtype: "afk_memory_sync", state: "failing", dir: "/m", since: "2026-10-30T21:07:59.000Z", error: "the server refused /api/runner/s/memory: 400 expected a memory exchange", failures: 1 }),
      sdk({ type: "system", subtype: "afk_memory_sync", state: "recovered", dir: "/m", since: "2026-10-30T21:07:59.000Z", error: "the server refused /api/runner/s/memory: 400 expected a memory exchange", failures: 12 }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "memory isn't reaching the store · the server refused /api/runner/s/memory: 400 expected a memory exchange" },
      { kind: "info", text: "memory reaches the store again · 12 exchanges failed from 21:07 UTC" },
    ]);
  });
});

describe("a pod's transcript the hub kept in part or not at all (AFK-8988)", () => {
  it("draws what the runner told, in words naming the hub's cap", () => {
    const t = replay([
      sdk({ type: "system", subtype: "afk_transcript_kept", kept: "since_compaction", bytes: 300 * 1024 ** 2, sent: 20 * 1024 ** 2, most: 56 * 1024 ** 2 }),
      sdk({ type: "system", subtype: "afk_transcript_kept", kept: "none", bytes: 300 * 1024 ** 2, sent: 80 * 1024 ** 2, most: 56 * 1024 ** 2 }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "conversation kept from its last compaction · 300.0 MiB whole was past the 56.0 MiB the hub keeps, so 20.0 MiB went up" },
      { kind: "info", text: "conversation not kept on the hub · 80.0 MiB is past the 56.0 MiB the hub keeps, so a revive in another cell starts without it" },
    ]);
  });
});

describe("SendMessage afk delivered or saved (AFK-3994)", () => {
  const to = "afk/do/AFK-1";
  const call = (name = "SendMessage") =>
    sdk({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "m1", name, input: { to, message: "hello" } }] },
    });
  const answer = (content: string, is_error = true) =>
    sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "m1", is_error, content }] } });
  const drawn = (events: SessionEvent[]) => replay(events).items[0] as Extract<Item, { kind: "tool" }>;

  const sent = {
    "the relay delivered it": relayDeliveredReason(to),
    "it was saved for a parked Do": peerSavedReason(to, true),
    "it was saved for a Do whose revive needs hold": peerSavedReason(to, true, ["AFK-2"]),
    "it was saved for a Do waiting on its landing": peerSavedReason(to, false, [], "landing"),
    "an ended role's session heard it": peerRoleDeliveredReason("afk/role/AFK-3"),
    "an ended role's session was still starting": peerRoleStillWakingReason("afk/role/AFK-3"),
    "an exploration revived for a reply was still starting": peerExplorationStillWakingReason("afk/explore/AFK-4"),
    // Words since retired, which transcripts recorded then still carry.
    "an older Do revive delivered it": `Delivered — not an error. ${to} had ended, parked on its todo, so the platform revived it with your message; it is working again. Do not resend.`,
    "an older save": `Saved — not an error. ${to} is parked on its todo, so the platform saved your message; it hears it, ahead of new work, when a slot is free in its cell. Do not resend.`,
  };
  for (const [when, reason] of Object.entries(sent)) {
    it(`draws it as sent when ${when}, its words unchanged`, () => {
      const row = drawn([call(), answer(reason)]);
      expect(row.isError).toBe(false);
      expect(row.result).toBe(reason);
    });
  }

  // AFK-8353: the words an exploration's sender hears while its revive comes up (AFK-8272), pinned.
  it("tells an exploration's sender that its revive is still coming up, and that it hears if it never does", () => {
    expect(peerExplorationStillWakingReason("afk/explore/AFK-4")).toBe(
      "Probably delivered — not an error. afk/explore/AFK-4 had been ended an hour idle, so the platform is reviving it with your reply; it has not finished starting. Do not resend now: if it never comes up, the platform tells you so.",
    );
  });

  const failed = {
    "no live session has the name": relayNoPeerReason(to),
    "two sessions share the name": relayAmbiguousReason(to, [`${to} [a]`, `${to} [b]`]),
    "no session of the role could start": peerRoleNotDeliveredReason("afk/role/AFK-3", "no slot"),
  };
  for (const [when, reason] of Object.entries(failed)) {
    it(`still draws it as failed when ${when}`, () => {
      expect(drawn([call(), answer(reason)]).isError).toBe(true);
    });
  }

  it("draws the CLI's own send as it did", () => {
    expect(drawn([call(), answer("Message sent.", false)]).isError).toBe(false);
  });

  it("reads the outcome whichever of the call and its result folds first", () => {
    expect(drawn([answer(relayDeliveredReason(to)), call()]).isError).toBe(false);
    expect(drawn([answer(relayNoPeerReason(to)), call()]).isError).toBe(true);
  });

  it("leaves another tool's failure with the same words failed", () => {
    expect(drawn([call("Bash"), answer(relayDeliveredReason(to))]).isError).toBe(true);
  });
});

describe("a cell session's start clamped at what its cell can give (AFK-10860)", () => {
  const GiB = 1024 ** 3;
  const sized = (memoryBytes: number, learnedBytes?: number) => ({ memoryBytes, ...(learnedBytes === undefined ? {} : { learnedBytes }), cpuMillis: 250, memoryLimitBytes: 7 * GiB, lives: 24, learned: true, warm: false, moved: false, job: "do", product: "Widget" });
  const info = (t: Transcript) => t.items.filter((i) => i.kind === "info").map((i) => (i as { text: string }).text);

  it("shows one line naming the size it learned and the size it asks", () => {
    expect(info(replay([ev("cell_sized", sized(4.5 * GiB, 7 * GiB))]))).toEqual(["asks 4.5 GiB, the most the cell can give · 7.0 GiB learned from 24 recent Dos of Widget · it may use up to 7.0 GiB"]);
  });

  it("shows nothing for a start that asked what it learned, nor for a record from before", () => {
    expect(info(replay([ev("cell_sized", sized(4.5 * GiB, 4.5 * GiB)), ev("cell_sized", sized(4.5 * GiB))]))).toEqual([]);
  });
});

describe("a cell session's own disk (AFK-9717)", () => {
  it("shows each filling the hub told or moved on, and a revive after the hub's own move as the hub's", async () => {
    const { runnerLostLine } = await import("@/lib/transcript");
    const t = replay([ev("disk_filling", { line: "the session's disk is filling: 3.6 GiB of 15.6 GiB free, holding /tmp 12.0 GiB · told", level: "filling" }), ev("disk_filling", { level: "full" })]);
    expect(t.items.filter((i) => i.kind === "info").map((i) => (i as { text: string }).text)).toEqual(["the session's disk is filling: 3.6 GiB of 15.6 GiB free, holding /tmp 12.0 GiB · told", "the session's disk is filling"]);
    expect(runnerLostLine({ cause: "moved", reason: "disk_full" })).toBe("revived in a new pod, after the session's disk filled");
    expect(runnerLostLine({ cause: "moved", reason: "pressure" })).toBe("revived in a new pod, after it stalled under memory pressure");
    expect(runnerLostLine({ cause: "moved", reason: "evicted" })).toBe("revived in a new pod, after its cell moved it");
  });
});

describe("a long fold's tool rows (AFK-11490)", () => {
  const call = (id: string) => sdk({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: id } }] } });
  const result = (id: string, content: string) => sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });

  it("finds each call's row for its result without a scan of every row", () => {
    const t = new Transcript();
    // Each scan of the rows, counted wherever it comes from (AFK-11490).
    const findIndex = Array.prototype.findIndex;
    let scans = 0;
    const spy = vi.spyOn(Array.prototype, "findIndex").mockImplementation(function (this: unknown[], ...args) {
      if (this === t.items) scans++;
      return findIndex.apply(this, args as Parameters<typeof findIndex>);
    });
    try {
      for (let i = 0; i < 2_000; i++) {
        t.apply(call(`t${i}`));
        t.apply(result(`t${i}`, `read ${i}`));
      }
    } finally {
      spy.mockRestore();
    }
    expect(t.items).toHaveLength(2_000);
    expect(t.items.every((r, i) => r.kind === "tool" && r.toolId === `t${i}` && r.result === `read ${i}`)).toBe(true);
    expect(scans).toBe(0);
  });

  it("still finds a call's row once rows are put in ahead of it, and a result before its call", () => {
    const a = call("a");
    const t = replay([
      a,
      call("b"),
      // A turn's marker read late goes in ahead of the rows a later event made (AFK-132).
      ev("turn_woken", { turn: a.seq, by: "user" }),
      result("b", "bee"),
      result("a", "ay"),
      result("c", "sea"),
      call("c"),
    ]);
    expect(t.items.map((i) => i.kind)).toEqual(["tool", "info", "tool", "tool"]);
    const tools = t.items.filter((i) => i.kind === "tool");
    expect(tools.map((i) => [i.toolId, i.result])).toEqual([
      ["a", "ay"],
      ["b", "bee"],
      ["c", "sea"],
    ]);
  });

  it("folds the same rows as a transcript restored from its snapshot goes on", () => {
    const whole = replay([call("x"), stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })]);
    const restored = Transcript.from(JSON.parse(JSON.stringify(whole.snapshot())));
    for (const t of [whole, restored]) {
      t.apply(sdk({ type: "result", subtype: "success" }));
      t.apply(result("x", "done"));
    }
    expect(restored.snapshot().items).toEqual(whole.snapshot().items);
    expect(restored.items.some((i) => "streaming" in i && i.streaming)).toBe(false);
    expect(restored.items.find((i) => i.kind === "tool")).toMatchObject({ result: "done" });
  });
});

describe("a session's proposed teams (AFK-14771)", () => {
  it("names the teams a call proposes on its tool row, as a batch names its headers", () => {
    expect(toolHeaderParts(QUESTIONS_TOOL, { teams: [{ name: "Payments platform" }, { name: "Identity and access" }] })).toEqual({ title: "New teams", secondary: "Payments platform · Identity and access", mono: false });
  });

  it("draws each proposal stored as a line, and each settling as the presser's answer in the Inbox", () => {
    const sam = { id: "p1", name: "Sam Okafor" };
    const laurence = { id: "p2", name: "Laurence Hartgill" };
    const t = replay([
      ev("team_proposed", { proposalId: "a", name: "Identity and access", waitsIn: "Sam Okafor's Inbox" }),
      ev("team_proposal_settled", { proposalId: "d", name: "Data protection office", outcome: "added", by: sam }),
      ev("team_proposal_settled", { proposalId: "b", name: "Brand and content", outcome: "not_added", by: sam, reason: "Brand work goes through the agency." }),
      ev("team_proposal_settled", { proposalId: "a", name: "Identity and access", outcome: "changed", by: laurence, changes: ["Who holds it: Jo Bell, where ACME-170 proposed Sam Okafor", "Their people: Ken Ito, security engineer, added"] }),
    ]);
    expect(bare(t.items)).toEqual([
      { kind: "info", text: "Proposed a team: Identity and access · waiting in Sam Okafor's Inbox" },
      { kind: "answer", header: "New team", question: "Data protection office", labels: ["Added as proposed"], recommended: false, person: sam, at: "2026-08-25T00:00:00Z", where: "inbox" },
      { kind: "answer", header: "New team", question: "Brand and content", labels: ["Not added"], typed: "Brand work goes through the agency.", recommended: false, person: sam, at: "2026-08-25T00:00:00Z", where: "inbox" },
      {
        kind: "answer",
        header: "New team",
        question: "Identity and access",
        labels: ["Added as changed"],
        typed: "Who holds it: Jo Bell, where ACME-170 proposed Sam Okafor. Their people: Ken Ito, security engineer, added.",
        recommended: false,
        person: laurence,
        at: "2026-08-25T00:00:00Z",
        where: "inbox",
      },
    ]);
  });
});
