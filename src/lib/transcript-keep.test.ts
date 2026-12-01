import { describe, expect, it } from "vitest";
import { keepTranscript, sinceLastCompaction, transcriptKeptWords } from "./transcript-keep";

// A CLI transcript's lines, shaped as Claude Code writes them: messages carry parentUuid, metadata doesn't.
const msg = (uuid: string, parent: string | null, text = "x") => JSON.stringify({ parentUuid: parent, uuid, type: "user", message: { role: "user", content: text } });
const boundary = (uuid: string, preserved = false) =>
  JSON.stringify({ parentUuid: null, logicalParentUuid: "m2", uuid, type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: 1, ...(preserved ? { preservedSegment: { headUuid: "m1" } } : {}) } });
const title = JSON.stringify({ type: "custom-title", customTitle: "Do AFK-1", sessionId: "s" });

describe("a transcript cut at its last compaction (AFK-8988)", () => {
  it("drops the message lines before the last compaction that preserves nothing, and keeps every other line", () => {
    const body = [title, msg("m1", null), msg("m2", "m1"), boundary("b1"), msg("m3", "b1"), boundary("b2"), msg("m4", "b2")].join("\n");
    expect(sinceLastCompaction(body)).toBe([title, boundary("b2"), msg("m4", "b2")].join("\n"));
  });

  it("cuts nowhere at a compaction that preserves a segment, nor where there is none or nothing before it", () => {
    expect(sinceLastCompaction([msg("m1", null), boundary("b1", true), msg("m2", "b1")].join("\n"))).toBeNull();
    expect(sinceLastCompaction([msg("m1", null), msg("m2", "m1")].join("\n"))).toBeNull();
    expect(sinceLastCompaction([boundary("b1"), msg("m2", "b1")].join("\n"))).toBeNull();
    expect(sinceLastCompaction([title, boundary("b1"), msg("m2", "b1")].join("\n"))).toBeNull();
  });
});

describe("keeping a transcript on the hub past its cap (AFK-8988)", () => {
  const long = [msg("m1", null, "y".repeat(5000)), boundary("b1"), msg("m2", "b1")].join("\n");
  const hub = (most: number) => {
    const puts: number[] = [];
    const put = async (b: string) => {
      puts.push(b.length);
      return b.length > most ? { status: 413, body: JSON.stringify({ error: `a body here is at most ${most} bytes`, most }) } : { status: 200, body: '{"ok":true}' };
    };
    return { puts, put };
  };

  it("puts a transcript under the cap once, and tells nobody", async () => {
    const h = hub(1_000_000);
    expect(await keepTranscript(long, h.put)).toEqual({ status: 200, told: null });
    expect(h.puts).toEqual([long.length]);
  });

  it("puts one past the cap again from its last compaction, and the record says so", async () => {
    const h = hub(1000);
    const cut = sinceLastCompaction(long)!;
    const r = await keepTranscript(long, h.put);
    expect(h.puts).toEqual([long.length, cut.length]);
    expect(r).toEqual({ status: 200, told: { type: "system", subtype: "afk_transcript_kept", kept: "since_compaction", bytes: long.length, sent: cut.length, most: 1000 } });
  });

  it("tells the record the conversation is not kept where even its last compaction on is past the cap, putting nothing it knows is refused", async () => {
    const h = hub(10);
    const r = await keepTranscript(long, h.put);
    expect(h.puts).toEqual([long.length]);
    expect(r.told).toMatchObject({ kept: "none", most: 10, sent: sinceLastCompaction(long)!.length });
    const none = hub(10);
    expect((await keepTranscript(msg("m1", null, "z".repeat(100)), none.put)).told).toMatchObject({ kept: "none", most: 10 });
  });

  it("tells nothing of a refusal for anything but size, nor of a hub away", async () => {
    expect(await keepTranscript(long, async () => ({ status: 409, body: "" }))).toEqual({ status: 409, told: null });
    expect(await keepTranscript(long, async () => null)).toEqual({ status: null, told: null });
  });

  it("words what the record shows, with the hub's cap", () => {
    expect(transcriptKeptWords({ kept: "since_compaction", bytes: 300 * 1024 ** 2, sent: 20 * 1024 ** 2, most: 56 * 1024 ** 2 })).toBe(
      "conversation kept from its last compaction · 300.0 MiB whole was past the 56.0 MiB the hub keeps, so 20.0 MiB went up",
    );
    expect(transcriptKeptWords({ kept: "none", bytes: 300 * 1024 ** 2, sent: 80 * 1024 ** 2, most: null })).toBe(
      "conversation not kept on the hub · 80.0 MiB is past what the hub keeps, so a revive in another cell starts without it",
    );
    // A cut of a few hundred bytes, as a pinned copy's drive sent (386 bytes of 100 MiB, 22 Nov 2026).
    expect(transcriptKeptWords({ kept: "since_compaction", bytes: 104867268, sent: 386, most: null })).toBe(
      "conversation kept from its last compaction · 100.0 MiB whole was past what the hub keeps, so 1 KiB went up",
    );
  });
});
