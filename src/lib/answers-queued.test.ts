import { describe, expect, it } from "vitest";
import { heldCardLine, LINE3_CHARS, queuedCardLine, queuedLead, queuedSessionLine, savedLeadLine } from "./answers-queued";

describe("why a Do owed answers has not resumed", () => {
  it("says it on the card and in the session view", () => {
    expect(queuedCardLine("Do sessions are paused")).toBe(
      "Answers saved · resumes when a slot is free — Do sessions are paused",
    );
    expect(queuedSessionLine("Do sessions are paused")).toBe(
      "Your answers are saved. This session resumes with them when a slot is free — Do sessions are paused.",
    );
  });
});

describe("what a queued card leads with (AFK-775)", () => {
  const none = { restAt: null, waitOn: null };
  it("says answers are saved where they are owed, whatever it waited on", () => {
    expect(queuedLead({ ...none, waitOn: { kind: "todo", todoId: "x", ref: "AFK-717" } }, true)).toBe("Answers saved");
  });

  it("names what is over for a wait that owes nothing", () => {
    expect(queuedLead({ ...none, waitOn: { kind: "todo", todoId: "x", ref: "AFK-717" } }, false)).toBe("AFK-717 closed");
    expect(queuedLead({ ...none, waitOn: { kind: "health", url: "http://x", commit: "abcdef123" } }, false)).toBe(
      "abcdef1 is live",
    );
    expect(queuedLead({ ...none, waitOn: { kind: "session", name: "afk/do/AFK-9" } }, false)).toBe(
      "afk/do/AFK-9 has written",
    );
    const now = Date.parse("2026-10-12T15:00:00");
    expect(queuedLead({ restAt: new Date("2026-10-12T14:00:00").toISOString(), waitOn: null }, false, now)).toBe(
      "rested until 14:00",
    );
  });

  it("puts the lead on the card's line", () => {
    expect(queuedCardLine("afk is at its limit of 2", "AFK-717 closed")).toBe(
      "AFK-717 closed · resumes when a slot is free — afk is at its limit of 2",
    );
  });
});

describe("whose message a parked card has saved (AFK-1649)", () => {
  const onPeer = { restAt: null, waitOn: { kind: "session" as const, name: "afk/do/AFK-1384" } };
  it("names each sender by its ref", () => {
    expect(queuedLead(onPeer, false, 0, ["afk/do/AFK-1384"])).toBe("AFK-1384's message saved");
    expect(queuedLead(onPeer, false, 0, ["afk/do/AFK-1384", "afk/do/AFK-1384"])).toBe("AFK-1384's messages saved");
    expect(queuedLead(onPeer, false, 0, ["afk/do/AFK-1384", "afk/explore/AFK-1063"])).toBe(
      "AFK-1384's and AFK-1063's messages saved",
    );
    expect(queuedLead(onPeer, false, 0, ["a/do/AFK-1", "a/do/AFK-2", "a/do/AFK-3"])).toBe(
      "Messages from AFK-1 and 2 others saved",
    );
    expect(queuedCardLine("the cell is full", queuedLead(onPeer, false, 0, ["afk/do/AFK-1384"]))).toBe(
      "AFK-1384's message saved · resumes when a slot is free — the cell is full",
    );
  });
  it("lets answers lead, and leaves the platform's own word to the wait's lead", () => {
    expect(queuedLead(onPeer, true, 0, ["afk/do/AFK-1384"])).toBe("Answers saved");
    expect(queuedLead(onPeer, false, 0, [null])).toBe("afk/do/AFK-1384 has written");
  });
});

describe("a card a need holds instead of a slot (AFK-2787)", () => {
  const lead = "devsquad-cell-fence carries afk-deploy 446ae77";
  it("names the needs it resumes behind, three by ref and past three the first two", () => {
    expect(heldCardLine(["AFK-1570"], lead)).toBe(`${lead} · resumes once AFK-1570 closes`);
    expect(heldCardLine(["AFK-1570", "AFK-2791"], lead)).toBe(`${lead} · resumes once AFK-1570 and AFK-2791 close`);
    expect(heldCardLine(["AFK-1", "AFK-2", "AFK-3"], lead)).toBe(`${lead} · resumes once AFK-1, AFK-2 and AFK-3 close`);
    expect(heldCardLine(["AFK-1570", "AFK-2791", "AFK-3", "AFK-4"], lead)).toBe(
      `${lead} · resumes once AFK-1570, AFK-2791 and 2 more close`,
    );
  });
});

// AFK-5119: a landing or a Verify ends by itself, so once it has, what met the wait leads and the senders follow;
// and where Line 3 would pass its two lines at the 216px column floor, *starts in about …* drops first, then the
// senders' lead shortens to a count.
describe("a card whose Do sleeps on its own landing or Verify (AFK-5119)", () => {
  const landed = { restAt: null, waitOn: { kind: "landing" as const, landingId: "l", repo: "afk", branch: "b", outcome: "landed" as const, landed: "9d41c7b00" } };
  const passed = { restAt: null, waitOn: { kind: "verify" as const, verificationId: "v", repo: "afk", branch: "b", round: 2, outcome: "passed" as const } };

  it("leads a queued card with what met the wait, and the senders after it", () => {
    expect(queuedLead(landed, false, 0, ["afk/do/AFK-5118"])).toBe("landed afk 9d41c7b · 1 message saved");
    expect(queuedLead(passed, false, 0, ["afk/do/AFK-5118", "afk/do/AFK-5129"])).toBe("the Verify passed · 2 messages saved");
    expect(queuedCardLine("the cell is full", queuedLead(landed, false, 0, ["afk/do/AFK-5118"]))).toBe(
      "landed afk 9d41c7b · 1 message saved · resumes when a slot is free — the cell is full",
    );
    // The platform's word alone leaves the wait's lead as it was, and answers still lead.
    expect(queuedLead(landed, false, 0, [null])).toBe("landed afk 9d41c7b");
    expect(queuedLead(landed, true, 0, ["afk/do/AFK-5118"])).toBe("Answers saved");
  });

  it("shortens the senders to a count beside *resumes when a slot is free*, which no named lead fits beside at 216px", () => {
    const short = { restAt: null, waitOn: { kind: "verify" as const, verificationId: "v", repo: "afk", branch: "b", round: 2, outcome: "passed" as const } };
    expect(`the Verify passed · AFK-1's message saved · resumes when a slot is free`.length).toBeGreaterThan(LINE3_CHARS);
    expect(queuedLead(short, false, 0, ["a/do/AFK-1"])).toBe("the Verify passed · 1 message saved");
  });

  it("leads a waiting card's line with whose messages are saved, dropping starts-in first, then shortening", () => {
    expect(savedLeadLine([], "2 ahead on afk · starts in about 40 min")).toBe("2 ahead on afk · starts in about 40 min");
    expect(savedLeadLine([null], "checking: suite · 4 min")).toBe("checking: suite · 4 min");
    expect(savedLeadLine(["afk/do/AFK-5118"], "checking: suite · 4 min")).toBe("AFK-5118's message saved · checking: suite · 4 min");
    expect(savedLeadLine(["afk/do/AFK-5118"], "next on afk · starts in about 9 min", "next on afk")).toBe(
      "AFK-5118's message saved · next on afk · starts in about 9 min",
    );
    expect(savedLeadLine(["afk/do/AFK-5118"], "2 ahead on afk · starts in about 40 min", "2 ahead on afk")).toBe(
      "AFK-5118's message saved · 2 ahead on afk",
    );
    expect(savedLeadLine(["a/do/AFK-12345", "a/do/AFK-12346"], "12 ahead on afk-deploy · starts in about 40 min", "12 ahead on afk-deploy")).toBe(
      "2 messages saved · 12 ahead on afk-deploy",
    );
    expect(
      savedLeadLine(["a/do/AFK-12345", "a/do/AFK-1", "a/do/AFK-2"], "12 ahead on afk-deploy · starts in about 40 min", "12 ahead on afk-deploy"),
    ).toBe("3 messages saved · 12 ahead on afk-deploy");
    expect(savedLeadLine(["a/do/AFK-12345", "a/do/AFK-1", "a/do/AFK-2"], "the Verify is reading round 3 · 1 h 40 min")).toBe(
      "3 messages saved · the Verify is reading round 3 · 1 h 40 min",
    );
    // The count is the floor: nothing else of the line drops.
    expect(savedLeadLine(["a/do/AFK-12345", "a/do/AFK-1", "a/do/AFK-2"], "checking: suite-1, suite-2, suite-3 and 7 more · 14 min")).toBe(
      "3 messages saved · checking: suite-1, suite-2, suite-3 and 7 more · 14 min",
    );
  });
});
