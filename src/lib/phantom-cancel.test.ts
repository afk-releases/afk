import { describe, expect, it } from "vitest";
import { PHANTOM_CANCEL_TEXT, phantomCancels } from "./phantom-cancel";
import { phantomCancelMessage } from "./wakes";

/*
 * The shapes are the record's (session_events, AFK-1483): AFK-1135's
 * `date -u +%T` on 18 Oct 2026 verbatim, and the other kinds as CLI 2.1.296
 * writes them.
 */

function toolResult(id: string, content: unknown, meta: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", content, is_error: true, tool_use_id: id }] },
    parent_tool_use_id: null,
    session_id: "87882060-c6b5-4faf-a7cb-adb5e7c95777",
    uuid: "dce461cf-5e08-4ba0-84a8-52d53f0d572d",
    timestamp: "2026-10-18T15:05:09.861Z",
    tool_use_result: typeof content === "string" ? content : "",
    ...(meta ? { tool_result_meta: [{ id, ...meta }] } : {}),
    ...extra,
  };
}

const AFK_1135 = toolResult("toolu_0143zbudarKzkMLpCQBkDXyF", PHANTOM_CANCEL_TEXT, { non_execution_kind: "cancelled" });

/* The CLI's own words for the other ways a call does not run. */
const EXPIRED =
  "[Tool call not completed: an approval request expired with no answer, so the action awaiting approval did not run. Nobody refused it, so this is not the user's decision; ask again if it is still needed.]";
const OVERTAKEN =
  "[Tool call not completed: an approval request was still unanswered when the message that follows arrived and was closed, so the action awaiting approval did not run. Nobody refused it, so this is not the user's decision; ask again if it is still needed.]";
const INTERRUPTED = "[Request interrupted by user for tool use]";
/* afk's own answers to a person's No on a permission card (session-manager.ts). */
const DENY_DEFAULT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const DENY_REASON =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user provided the following reason for the rejection: not now";
const CLASSIFIER_BLOCK =
  "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Credential Exploration]. If you have other tasks that don't depend on this action, continue working on those.";

describe("phantomCancels", () => {
  it("recognises Claude Code's own cancel, as AFK-1135's was recorded", () => {
    expect(phantomCancels(AFK_1135)).toEqual(["toolu_0143zbudarKzkMLpCQBkDXyF"]);
  });

  it("recognises it in text blocks, and each cancelled call of a batch", () => {
    const batch = {
      ...AFK_1135,
      message: {
        role: "user",
        content: [
          { type: "tool_result", content: [{ type: "text", text: PHANTOM_CANCEL_TEXT }], is_error: true, tool_use_id: "a" },
          { type: "tool_result", content: PHANTOM_CANCEL_TEXT, is_error: true, tool_use_id: "b" },
        ],
      },
      tool_result_meta: [
        { id: "a", non_execution_kind: "cancelled" },
        { id: "b", non_execution_kind: "cancelled" },
      ],
    };
    expect(phantomCancels(batch)).toEqual(["a", "b"]);
  });

  it("leaves a person's No alone: user-rejected, with their decision on it", () => {
    for (const text of [DENY_DEFAULT, DENY_REASON, PHANTOM_CANCEL_TEXT]) {
      const no = toolResult("t", text, {
        non_execution_kind: "user-rejected",
        permission_decision: { decision: "reject", source: "user" },
      });
      expect(phantomCancels(no)).toEqual([]);
    }
  });

  it("leaves afk's card denials alone even marked cancelled, since their text differs", () => {
    for (const text of [DENY_DEFAULT, DENY_REASON]) {
      expect(phantomCancels(toolResult("t", text, { non_execution_kind: "cancelled" }))).toEqual([]);
    }
  });

  it("leaves a classifier block alone", () => {
    const blocked = toolResult("t", CLASSIFIER_BLOCK, {
      non_execution_kind: "automode-blocked",
      permission_decision: { decision: "reject", source: "classifier", reason_type: "classifier" },
    });
    expect(phantomCancels(blocked)).toEqual([]);
    expect(phantomCancels(toolResult("t", CLASSIFIER_BLOCK, { non_execution_kind: "cancelled" }))).toEqual([]);
  });

  it("leaves Esc or Stop alone: interrupted", () => {
    expect(phantomCancels(toolResult("t", INTERRUPTED, { non_execution_kind: "interrupted" }))).toEqual([]);
    expect(phantomCancels(toolResult("t", PHANTOM_CANCEL_TEXT, { non_execution_kind: "interrupted" }))).toEqual([]);
  });

  it("leaves the two cancels that already say nobody refused it", () => {
    for (const text of [EXPIRED, OVERTAKEN]) {
      expect(phantomCancels(toolResult("t", text, { non_execution_kind: "cancelled" }))).toEqual([]);
    }
  });

  it("needs the kind as well as the text, and no decision beside it", () => {
    expect(phantomCancels(toolResult("t", PHANTOM_CANCEL_TEXT, null))).toEqual([]);
    expect(
      phantomCancels(toolResult("t", PHANTOM_CANCEL_TEXT, { non_execution_kind: "cancelled", permission_decision: { decision: "reject", source: "hook" } })),
    ).toEqual([]);
  });

  it("stops by itself once Claude Code's text changes", () => {
    expect(phantomCancels(toolResult("t", `${PHANTOM_CANCEL_TEXT} `, { non_execution_kind: "cancelled" }))).toEqual([]);
  });

  it("leaves a subagent's cancels to the subagent, and anything that is not a user message", () => {
    expect(phantomCancels({ ...AFK_1135, parent_tool_use_id: "toolu_task" })).toEqual([]);
    expect(phantomCancels({ type: "assistant", message: { content: [] } })).toEqual([]);
    expect(phantomCancels(null)).toEqual([]);
  });
});

describe("phantomCancelMessage", () => {
  it("says nobody declined, names the call and the time, and says to carry on", () => {
    const text = phantomCancelMessage("Bash", new Date("2026-10-18T15:05:09.861Z"));
    expect(text).toContain("Nobody declined your `Bash` call at 15:05:09 UTC");
    expect(text).toContain("Claude Code cancelled it on its own");
    expect(text).toContain("Re-run the call if you still need it, and carry on");
  });

  it("still reads where the call is not known", () => {
    expect(phantomCancelMessage(null, new Date("2026-10-18T15:05:09Z"))).toContain("Nobody declined your last tool call");
  });
});
