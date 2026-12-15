import { describe, expect, it } from "vitest";
import { LOST_CALL_TEXT_MAX, lostCallText } from "./lost-call-tells";
import { platformText } from "./platform-text";
import { CUT_OFF_CALL, lostCallsWords, withLostCalls } from "./wakes";

/** An MCP answer of one text block. */
const answer = (text: string, isError = false) => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } });

/** What a call lost with its pod came to, as its words read it (AFK-14080). */
describe("a lost call's words (AFK-14080)", () => {
  it("redacts the answer by the rules as they are now", async () => {
    const text = await lostCallText({ name: "mcp__harness__read_todo", answer: answer("the key AKIABOGUSABCDEFGHIJK leaked"), parked: false }); // gitleaks:allow
    expect(text.text).not.toContain("AKIABOGUSABCDEFGHIJK"); // gitleaks:allow
    expect(text.text).toContain("the key ");
  });

  it("keeps the head of a long answer and marks the cut", async () => {
    const long = `${"a".repeat(LOST_CALL_TEXT_MAX)}TAIL`;
    const text = await lostCallText({ name: "mcp__harness__read_session", answer: answer(long), parked: false });
    expect(text.text).toBe(`${"a".repeat(LOST_CALL_TEXT_MAX)}… (cut at ${LOST_CALL_TEXT_MAX} characters of ${LOST_CALL_TEXT_MAX + 4})`);
    const whole = await lostCallText({ name: "mcp__harness__read_session", answer: answer("a".repeat(LOST_CALL_TEXT_MAX)), parked: false });
    expect(whole.text).toBe("a".repeat(LOST_CALL_TEXT_MAX));
  });

  it("reads an error, an RPC error and a block that isn't text", async () => {
    expect(await lostCallText({ name: "mcp__harness__wait_for", answer: answer("refused: subject too long", true), parked: false })).toMatchObject({ text: "refused: subject too long", error: true, round: false });
    expect(await lostCallText({ name: "mcp__harness__x", answer: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "unknown tool: x" } }, parked: false })).toMatchObject({ text: "unknown tool: x", error: true });
    const image = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "a screen" }, { type: "image", data: "", mimeType: "image/png" }] } };
    expect((await lostCallText({ name: "mcp__harness__read_asset", answer: image, parked: false })).text).toBe("a screen\n(a block of type image)");
  });

  it("reads a round only where a parked wait_for waits on a Verify", async () => {
    const round = JSON.stringify({ waiting: true, on: { kind: "verify" } });
    expect((await lostCallText({ name: "mcp__harness__wait_for", answer: answer(round), parked: true })).round).toBe(true);
    expect((await lostCallText({ name: "mcp__harness__wait_for", answer: answer(round), parked: false })).round).toBe(false);
    expect((await lostCallText({ name: "mcp__harness__wait_for", answer: answer(JSON.stringify({ waiting: true, on: { kind: "todo" } })), parked: true })).round).toBe(false);
    expect((await lostCallText({ name: "mcp__harness__rest_until", answer: answer(round), parked: true })).round).toBe(false);
    expect((await lostCallText({ name: "mcp__harness__wait_for", answer: answer("not json"), parked: true })).round).toBe(false);
  });

  it("says several calls as several, and nothing where none was lost", () => {
    const call = (name: string) => ({ name, text: "ok", error: false, parked: false, round: false });
    expect(lostCallsWords([], [])).toBe("");
    expect(lostCallsWords([call("mcp__harness__a"), call("mcp__harness__b")], ["mcp__harness__c", "mcp__harness__d"])).toBe(
      "afk's server finished these calls to its own tools after your session was lost, so each took effect whatever your transcript gives it, and you don't make it again.\n\n" +
        "mcp__harness__a answered:\nok\n\nmcp__harness__b answered:\nok\n\n" +
        "afk's server is still running mcp__harness__c, mcp__harness__d, which your session had running when it was lost: each answer comes to you as a message once it finishes, so don't make them again.\n\n" +
        "The rule that follows is for every other call.",
    );
  });

  it("puts the words ahead of CUT_OFF_CALL, after words without it, and leaves words alone where nothing was lost", () => {
    const loss = platformText(`Your pod went. ${CUT_OFF_CALL}`);
    expect(String(withLostCalls(loss, "LOST."))).toBe(`Your pod went. LOST. ${CUT_OFF_CALL}`);
    expect(String(withLostCalls(platformText("Your background task went."), "LOST."))).toBe("Your background task went.\n\nLOST.");
    expect(withLostCalls(loss, "")).toBe(loss);
  });
});
