import { describe, expect, it } from "vitest";
import { LOST_CALL_TEXT_MAX, keptForLostAsk, lostAtRevive, lostCallText } from "./lost-call-tells";
import { askedOf, type LostCall, noteAsked, noteCall, putBackLostAsks, putBackLostCalls, takeLostCalls } from "./lost-calls";
import { platformText } from "./platform-text";
import { CUT_OFF_CALL, keptAnswerWords, lostCallMessage, lostCallsWords, withLostCalls } from "./wakes";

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

  // AFK-14816: a lost ask_questions still running is made again, where every other call still running is waited on.
  it("tells a lost ask_questions still running to be made again, and the rest still running to be waited on", () => {
    expect(lostCallsWords([], ["mcp__harness__read_todo"], ["mcp__harness__ask_questions"])).toBe(
      "Your call to mcp__harness__ask_questions, which was running when your session was lost, will never finish on afk's server, so make it again now, with the same questions in the same words. " +
        "The call made again picks up wherever they went while you were away: it returns what was answered, held or sent on, and asks afresh only what nobody holds any more.\n\n" +
        "afk's server is still running mcp__harness__read_todo, which your session had running when it was lost: its answer comes to you as a message once it finishes, so don't make it again.\n\n" +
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

/** A holder's answer kept while the session was away, told as its lost ask_questions' (AFK-14810). */
describe("a lost ask_questions given its holder's kept answer (AFK-14810)", () => {
  const ITEM = { question: "Columns?", labels: ["Columns"], why: "they compare" };

  /* AFK-14816. A revive held a lost ask_questions as running, to be told
     once it finished, but nothing finishes it where its holder holds, sends
     on or ends without answering: the revive takes it to be made again. */
  it("takes a lost ask_questions still running to be made again, leaving the call on a live life and other calls alone", () => {
    const told: LostCall[] = [];
    noteCall("s-kept", "ask-gone", "mcp__harness__ask_questions", { gone: true });
    noteAsked("s-kept", "ask-gone", ["Columns?"]);
    const live = { gone: false };
    noteCall("s-kept", "ask-live", "mcp__harness__ask_questions", live);
    noteAsked("s-kept", "ask-live", ["Columns?"]);
    noteCall("s-kept", "read-gone", "mcp__harness__read_todo", { gone: true });
    expect(takeLostCalls("s-kept", (c) => told.push(c))).toEqual({ finished: [], running: ["mcp__harness__read_todo"], askAgain: [{ name: "mcp__harness__ask_questions", asked: ["Columns?"] }] });
    // Taken to be made again, it is forgotten: an answer after the revive finishes nothing.
    expect(keptForLostAsk("s-kept", "the UX manager", [ITEM], [])).toBe(false);
    expect(told).toEqual([]);
    // The call on the life still live was left alone: once that life goes, it is the next revive's to make again.
    live.gone = true;
    expect(takeLostCalls("s-kept", () => {}).askAgain).toEqual([{ name: "mcp__harness__ask_questions", asked: ["Columns?"] }]);
  });

  it("holds again the lost asks a revive that never came up took", () => {
    noteCall("s-back", "ask-1", "mcp__harness__ask_questions", { gone: true });
    noteAsked("s-back", "ask-1", ["Columns?"]);
    const taken = takeLostCalls("s-back", () => {});
    expect(takeLostCalls("s-back", () => {}).askAgain).toEqual([]);
    putBackLostAsks("s-back", taken.askAgain);
    // Put back, the next revive says it, and a kept answer can still finish it.
    expect(keptForLostAsk("s-back", "the UX manager", [ITEM], [])).toBe(true);
    expect(takeLostCalls("s-back", () => {}).finished).toMatchObject([{ name: "mcp__harness__ask_questions", kept: true }]);
  });

  it("says a lost ask to make again at the revive, and puts it back where the revive never came up", async () => {
    noteCall("s-revive", "ask-1", "mcp__harness__ask_questions", { gone: true });
    noteAsked("s-revive", "ask-1", ["Columns?"]);
    const at = await lostAtRevive("s-revive");
    expect(at.words).toContain("Your call to mcp__harness__ask_questions, which was running when your session was lost, will never finish on afk's server, so make it again now");
    expect(at.parked).toBe(false);
    at.putBack();
    expect(takeLostCalls("s-revive", () => {}).askAgain).toEqual([{ name: "mcp__harness__ask_questions", asked: ["Columns?"] }]);
  });

  it("finishes a lost ask only with an answer to questions it asked", () => {
    noteCall("s-other", "ask-1", "mcp__harness__ask_questions", { gone: true });
    noteAsked("s-other", "ask-1", ["Light or dark?"]);
    noteCall("s-other", "ask-2", "mcp__harness__ask_questions", { gone: true });
    expect(keptForLostAsk("s-other", "the UX manager", [ITEM], [])).toBe(false);
    expect(takeLostCalls("s-other", () => {}).askAgain).toEqual([
      { name: "mcp__harness__ask_questions", asked: ["Light or dark?"] },
      { name: "mcp__harness__ask_questions", asked: [] },
    ]);
  });

  it("reads an ask's questions from its tools/call message", () => {
    const call = (args: unknown) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_questions", arguments: args } });
    expect(askedOf(call({ questions: [{ question: "A?" }, { header: "no text" }, { question: "B?" }] }))).toEqual(["A?", "B?"]);
    expect(askedOf(call({ todo_id: "AFK-1" }))).toBeUndefined();
    expect(askedOf(null)).toBeUndefined();
  });

  it("is carried by the revive still to come, among the finished calls", async () => {
    noteCall("s-later", "ask-1", "mcp__harness__ask_questions", { gone: true });
    noteAsked("s-later", "ask-1", ["Columns?"]);
    expect(keptForLostAsk("s-later", "the UX manager", [ITEM], [])).toBe(true);
    // Finished once: a second answer finds nothing still running.
    expect(keptForLostAsk("s-later", "someone else", [ITEM], [])).toBe(false);
    const taken = takeLostCalls("s-later", () => {});
    // A revive that never came up puts it back, still kept, for the next.
    putBackLostCalls("s-later", taken.finished);
    const { finished, running } = takeLostCalls("s-later", () => {});
    expect(finished).toMatchObject([{ kept: true }]);
    expect(running).toEqual([]);
    const text = await lostCallText(finished[0]);
    expect(text).toMatchObject({ kept: true, error: false, parked: false });
    expect(lostCallsWords([text], [])).toBe(
      "Your call to mcp__harness__ask_questions, which was running when your session was lost, will never finish on afk's server, so here is what the session holding its questions answered while you were away, as that call would have returned it.\n\n" +
        `Answered by the UX manager:\n- "Columns?": Columns (they compare)\n\nThat is the call's whole answer: don't ask these questions again.\n\n` +
        "The rule that follows is for every other call.",
    );
    expect(String(lostCallMessage(text))).not.toContain("took effect");
  });

  it("says what was taken over, typed, sent on and not yet answered, and what to ask again", () => {
    const words = keptAnswerWords(
      "the tech lead",
      [
        { question: "A?", labels: ["Yes"], other: "and soon", why: "w1" },
        { question: "B?", mine: true, why: "w2" },
        { question: "C?", forward: true, why: "w3" },
      ],
      ["D?"],
    );
    expect(words).toBe(
      `Answered by the tech lead:\n- "A?": Yes; and soon (w1)\n- "B?": taken over by the tech lead as its own work, so no longer yours (w2)\n- "C?": sent on by the tech lead rather than answered (w3)\nNot answered by the tech lead yet: "D?".\n\n` +
        `Ask only "C?", "D?" again with ask_questions, in the same words: the call asked again sends on what was sent on and waits on the tech lead for the rest.`,
    );
    expect(keptAnswerWords("x", [{ question: "C?", forward: true, why: "w" }], [])).toMatch(/: the call asked again sends on what was sent on\.$/);
    expect(keptAnswerWords("x", [ITEM], ["D?"])).toMatch(/: the call asked again waits on x for the rest\.$/);
  });
});
