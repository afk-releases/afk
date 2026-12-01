import { describe, expect, it } from "vitest";
import type { TodoVerify } from "./domain/activity";
import type { TodoWait } from "./domain/todos";
import { regionVerifySession, sentBackLine, verifyingLine, verifyPickerWords, verifyRoundWord, verifySessionsWords, verifyStartFailed } from "./verify-words";
import { nextTryLabel } from "./start-failure";

/* AFK-1747: what Activity and the todo pane say of a todo's Verify. */
const NOW = Date.parse("2026-10-22T12:00:00Z");
const wait: TodoWait = { kind: "verify", verificationId: "v-2", repo: "afk", branch: "b", round: 2 };
const verify = (over: Partial<TodoVerify> = {}): TodoVerify => ({
  round: 2,
  state: "running",
  sessionId: "v2",
  live: true,
  startedAt: "2026-10-22T11:56:00Z",
  endedAt: null,
  findings: 0,
  sessions: 2,
  startFailedAt: null,
  startFailures: 0,
  ...over,
});

describe("a card in Verifying", () => {
  it("says its round, live while its Verify reads", () => {
    expect(verifyRoundWord({ waitOn: wait }, verify())).toEqual({ text: "round 2", live: true });
    expect(verifyRoundWord({ waitOn: wait }, verify({ state: "queued", live: false, sessionId: null }))).toEqual({ text: "round 2", live: false });
    expect(verifyRoundWord({ waitOn: null }, verify())).toBeNull();
  });

  it("reads its Verify reading the round, or the round waiting for one", () => {
    expect(verifyingLine({ waitOn: wait }, verify(), NOW)).toBe("the Verify is reading round 2 · 4 min");
    expect(verifyingLine({ waitOn: wait }, verify({ state: "queued", live: false, sessionId: null, startedAt: null }), NOW)).toBe(
      "waiting for the Verify · round 2",
    );
  });

  // AFK-4781: a round queued again after a failed start says so and when it is tried, as a Do's failed start does.
  it("names a failed start's next try, or what holds a try already due, in the warning colour", () => {
    const failed = verify({ state: "queued", live: false, sessionId: null, startedAt: null, startFailedAt: "2026-10-22T11:59:00Z", startFailures: 2 });
    const at = nextTryLabel(failed, NOW)!;
    expect(at).toMatch(/^next try at /);
    expect(verifyingLine({ waitOn: wait }, failed, NOW)).toBe(`waiting for the Verify · round 2 · didn't start · ${at}`);
    expect(verifyStartFailed({ waitOn: wait }, failed)).toBe(true);
    const due = verify({ ...failed, startFailedAt: "2026-10-22T11:00:00Z" });
    expect(verifyingLine({ waitOn: wait }, due, NOW)).toBe("waiting for the Verify · round 2 · didn't start · next try any moment");
    expect(verifyingLine({ waitOn: wait }, due, NOW, "Dev Squad's cell is full")).toBe("waiting for the Verify · round 2 · didn't start · next try held: Dev Squad's cell is full");
    // Never while its backoff still runs: the time is what it says then.
    expect(verifyingLine({ waitOn: wait }, failed, NOW, "Dev Squad's cell is full")).toBe(`waiting for the Verify · round 2 · didn't start · ${at}`);
    expect(verifyStartFailed({ waitOn: wait }, verify({ state: "queued", live: false, sessionId: null, startedAt: null }))).toBe(false);
  });
});

describe("a send-back", () => {
  it("names the round that sent back and how many, until the next round is asked", () => {
    const sent = verify({ round: 1, state: "sent_back", live: false, findings: 2 });
    expect(sentBackLine({ state: "open", waitOn: null }, sent)).toBe("round 1 · the Verify sent back 2 findings");
    expect(sentBackLine({ state: "open", waitOn: { kind: "card" } }, verify({ round: 1, state: "sent_back", findings: 1 }))).toBe(
      "round 1 · the Verify sent back 1 finding",
    );
    // Asked again: the card is in Verifying, and says that instead.
    expect(sentBackLine({ state: "open", waitOn: wait }, sent)).toBeNull();
    expect(sentBackLine({ state: "open", waitOn: null }, verify({ state: "passed" }))).toBeNull();
    expect(sentBackLine({ state: "closed", waitOn: null }, sent)).toBeNull();
  });
});

describe("the spend line", () => {
  it("counts its Do and its Verify sessions apart", () => {
    expect(verifySessionsWords(1, { sessions: 2 })).toBe("1 Do · 2 Verify sessions");
    expect(verifySessionsWords(2, { sessions: 1 })).toBe("2 Dos · 1 Verify session");
    expect(verifySessionsWords(1, null)).toBeNull();
  });
});

/* AFK-2289: what Activity's region shows for a card in Verifying, and its picker's Verify rows. */
describe("the region beside a card in Verifying", () => {
  it("shows the live Verify in place of the parked Do", () => {
    expect(regionVerifySession({ waitOn: wait }, verify())).toBe("v2");
  });

  it("shows the parked Do while the round waits for a slot", () => {
    expect(regionVerifySession({ waitOn: wait }, verify({ state: "queued", live: false, sessionId: null }))).toBeNull();
  });

  it("keeps an ended round shown until its Do wakes and clears the wait", () => {
    const sentBack = verify({ state: "sent_back", live: false, findings: 2, endedAt: "2026-10-22T11:59:00Z" });
    expect(regionVerifySession({ waitOn: wait }, sentBack)).toBe("v2");
    expect(regionVerifySession({ waitOn: null }, sentBack)).toBeNull();
    // A wait on another round is not this one's.
    expect(regionVerifySession({ waitOn: { ...wait, round: 3 } }, sentBack)).toBeNull();
  });

  it("shows a live Verify even where its Do was woken early", () => {
    expect(regionVerifySession({ waitOn: null }, verify())).toBe("v2");
  });

  it("is the Do's with no Verify", () => {
    expect(regionVerifySession({ waitOn: null }, null)).toBeNull();
  });
});

describe("a Verify round in the region's picker", () => {
  const round = { round: 1, sessionId: "v1", findings: 0, at: "2026-10-22T12:15:00Z" };
  it("names the round and says how it ended", () => {
    const now = Date.parse("2026-10-24T12:00:00Z");
    const passedWhen = verifyPickerWords({ ...round, state: "passed" }, now).ended;
    expect(passedWhen).toMatch(/^passed Thu \d\d:15$/);
    expect(verifyPickerWords({ ...round, state: "passed" }, now).title).toBe("Verify · round 1");
    expect(verifyPickerWords({ ...round, state: "sent_back", findings: 2 }, now).ended).toBe("sent back 2 findings");
    expect(verifyPickerWords({ ...round, state: "running" }, now).ended).toBe("reading");
    expect(verifyPickerWords({ ...round, state: "lapsed" }, now).ended).toBe("ended without a verdict");
  });
});
