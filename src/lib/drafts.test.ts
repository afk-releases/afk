// @vitest-environment jsdom
//
// Composer drafts (AFK-3092): kept per person, dropped after 30 days, cleared
// on Sign out, and never a fault where the browser refuses storage.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cardDraftsGone,
  clearDraft,
  clearPersonDrafts,
  draftKeys,
  draftsFor,
  readDraft,
  readDraftFiles,
  setFileShelf,
  sweepDrafts,
  writeDraft,
  writeDraftFiles,
  type DraftFile,
  type FileShelf,
} from "./drafts";

/** IndexedDB's stand-in: jsdom has none. */
function memoryShelf(): FileShelf & { kept: Map<string, { files: DraftFile[]; at: number }> } {
  const kept = new Map<string, { files: DraftFile[]; at: number }>();
  return {
    kept,
    get: async (key) => kept.get(key) ?? null,
    put: async (key, value) => void kept.set(key, value),
    remove: async (key) => void kept.delete(key),
    entries: async () => [...kept].map(([key, v]) => ({ key, at: v.at })),
  };
}

const SHOT: DraftFile = { name: "shot.png", mediaType: "image/png", data: "AAA", dataUrl: "data:image/png;base64,AAA" };

let shelf: ReturnType<typeof memoryShelf>;

beforeEach(() => {
  localStorage.clear();
  shelf = memoryShelf();
  setFileShelf(shelf);
  draftsFor("p-avery");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  draftsFor(null);
});

describe("drafts", () => {
  it("keeps one person's drafts unseen by another signing in on the same browser", async () => {
    writeDraft("session:s1", "half a thought");
    await writeDraftFiles("session:s1", [SHOT]);

    draftsFor("p-jo");
    expect(readDraft("session:s1")).toBeNull();
    expect(await readDraftFiles("session:s1")).toEqual([]);
    writeDraft("session:s1", "Jo's own");

    draftsFor("p-avery");
    expect(readDraft("session:s1")?.text).toBe("half a thought");
    expect(await readDraftFiles("session:s1")).toEqual([SHOT]);
  });

  it("keeps nothing with nobody signed in", () => {
    draftsFor(null);
    writeDraft("session:s1", "anyone's");
    expect(localStorage.length).toBe(0);
    expect(readDraft("session:s1")).toBeNull();
  });

  it("clears a person's drafts, text and files, and nobody else's", async () => {
    writeDraft("session:s1", "Avery's");
    await writeDraftFiles("start:all", [SHOT]);
    draftsFor("p-jo");
    writeDraft("session:s1", "Jo's");

    await clearPersonDrafts("p-avery");

    expect(readDraft("session:s1")?.text).toBe("Jo's");
    draftsFor("p-avery");
    expect(readDraft("session:s1")).toBeNull();
    expect(await readDraftFiles("start:all")).toEqual([]);
  });

  it("drops a draft untouched for 30 days", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T09:00:00Z"));
    writeDraft("session:old", "from the first");
    await writeDraftFiles("session:old", [SHOT]);
    vi.setSystemTime(new Date("2026-11-20T09:00:00Z"));
    writeDraft("session:recent", "from the twentieth");

    vi.setSystemTime(new Date("2026-12-01T09:00:00Z"));
    expect(readDraft("session:old")?.text).toBe("from the first"); // 30 days to the minute: still kept
    vi.setSystemTime(new Date("2026-12-01T09:01:00Z"));
    expect(readDraft("session:old")).toBeNull();
    expect(await readDraftFiles("session:old")).toEqual([]);
    expect(readDraft("session:recent")?.text).toBe("from the twentieth");
  });

  it("sweeps every stale draft, read or not", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T09:00:00Z"));
    writeDraft("session:a", "a");
    await writeDraftFiles("session:a", [SHOT]);
    await sweepDrafts(new Date("2026-12-02T09:00:00Z").getTime());
    expect(localStorage.length).toBe(0);
    expect(shelf.kept.size).toBe(0);
  });

  it("clears on an accepted send only while the kept text is what was sent", () => {
    writeDraft("session:s1", "sent words");
    clearDraft("session:s1", "sent words");
    expect(readDraft("session:s1")).toBeNull();

    writeDraft("session:s1", "typed while it was out");
    clearDraft("session:s1", "sent words");
    expect(readDraft("session:s1")?.text).toBe("typed while it was out");
  });

  it("does nothing, and throws nothing, where storage refuses", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    setFileShelf({
      get: () => Promise.reject(new Error("no")),
      put: () => Promise.reject(new Error("no")),
      remove: () => Promise.reject(new Error("no")),
      entries: () => Promise.reject(new Error("no")),
    });
    expect(() => writeDraft("session:s1", "words")).not.toThrow();
    expect(readDraft("session:s1")).toBeNull();
    expect(() => clearDraft("session:s1", "words")).not.toThrow();
    await expect(writeDraftFiles("session:s1", [SHOT])).resolves.toBeUndefined();
    await expect(readDraftFiles("session:s1")).resolves.toEqual([]);
    await expect(clearPersonDrafts("p-avery")).resolves.toBeUndefined();
  });

  it("lists a session's card drafts by prefix", () => {
    writeDraft("card:s1:req-1", "why not");
    writeDraft("card:s1:q:Which one?", "neither");
    writeDraft("card:s2:req-9", "other session");
    expect(draftKeys("card:s1:").sort()).toEqual(["card:s1:q:Which one?", "card:s1:req-1"]);
  });
});

describe("cardDraftsGone", () => {
  const keys = [
    "card:s1:req-1",
    "card:s1:req-1:q:Pick one",
    "card:s1:stored:c-1",
    "card:s1:stored:c-2:q:Stored?",
    "card:s1:q:Live?",
  ];
  const nothingLoaded = { stored: null, liveLoaded: false, pending: null, questions: [], settled: [] };

  it("drops nothing before anything has loaded", () => {
    expect(cardDraftsGone("s1", keys, nothingLoaded)).toEqual([]);
  });

  it("drops a stored card's draft once the stored cards have loaded without it", () => {
    expect(cardDraftsGone("s1", keys, { ...nothingLoaded, stored: ["c-1"] })).toEqual(["card:s1:stored:c-2:q:Stored?"]);
  });

  it("keeps a live card's draft while it is pending, and drops it once another call or none is", () => {
    const pending = { requestId: "req-1", question: false };
    expect(cardDraftsGone("s1", keys, { ...nothingLoaded, liveLoaded: true, pending, questions: [] })).toEqual([
      "card:s1:q:Live?",
    ]);
    expect(
      cardDraftsGone("s1", keys, { ...nothingLoaded, liveLoaded: true, pending: { requestId: "req-2", question: false } }),
    ).toEqual(["card:s1:req-1", "card:s1:req-1:q:Pick one", "card:s1:q:Live?"]);
  });

  it("keeps a live question's draft through the gap between an answer and the next question", () => {
    const gap = { ...nothingLoaded, liveLoaded: true, pending: { requestId: "ask-1", question: true } };
    expect(cardDraftsGone("s1", ["card:s1:q:Live?"], gap)).toEqual([]);
    expect(cardDraftsGone("s1", ["card:s1:q:Live?"], { ...gap, settled: ["Live?"] })).toEqual(["card:s1:q:Live?"]);
    expect(cardDraftsGone("s1", ["card:s1:q:Live?"], { ...gap, questions: ["Live?"] })).toEqual([]);
  });

  it("leaves other sessions' drafts alone", () => {
    expect(cardDraftsGone("s2", keys, { ...nothingLoaded, stored: [], liveLoaded: true })).toEqual([]);
  });
});
