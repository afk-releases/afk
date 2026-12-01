import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { redactJsonl } from "../redaction";
import { currentRules } from "../redaction-rules";
import { endFrame, exportHold, exportTranscripts, frame, importTranscripts, indexTranscripts } from "./transcript-carry";
import { readTranscript } from "./transcripts";

/**
 * Resting M5 sessions' transcripts carried into the hub's store at the
 * switch (AFK-2539): whole or not at all, only for sessions the store holds,
 * and redacted on both sides.
 */

const CLI_A = "0b7f3a52-4c1e-4f7e-9d2a-5e8f0c1d2e3a";
const CLI_B = "0b7f3a52-4c1e-4f7e-9d2a-5e8f0c1d2e3b";
/** An AWS access key's shape, built so a secret scan of the tree doesn't read it as one. */
const PRINTED = ["AKIA", "BOGUSBOGUS234567"].join("");
const line = (uuid: string, text: string) =>
  JSON.stringify({ type: "user", uuid, parentUuid: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_01", content: text }] } });

function projects(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "carry-projects-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

async function exported(sessions: { sessionId: string; cliSessionId: string }[], root: string) {
  const rules = await currentRules();
  const chunks: Buffer[] = [];
  const out = await exportTranscripts(sessions, async (c) => void chunks.push(c), (t) => redactJsonl(t, rules).text, indexTranscripts(root));
  return { out, stream: Buffer.concat(chunks) };
}

/** The stream as a pipe hands it over: in small pieces that cut through headers and bodies. */
async function* pieces(b: Buffer, size = 7): AsyncGenerator<Buffer> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

const sid = () => `carry-${Math.random().toString(36).slice(2)}`;
const none = (t: string) => t;

describe("carrying transcripts to the hub (AFK-2539)", () => {
  it("keeps each session's transcript where a revive reads it, redacted, with nothing unasked for", async () => {
    const a = sid();
    const b = sid();
    const root = projects({
      [`-Users-someone--afk-scratch-x/${CLI_A}.jsonl`]: `${line("u-1", "hello")}\n${line("u-2", `key ${PRINTED}`)}\n`,
      [`-Users-someone-elsewhere/${CLI_B}.jsonl`]: `${line("u-3", "there")}\n`,
      [`-Users-someone-elsewhere/not-a-transcript.jsonl`]: "x\n",
    });
    const { out, stream } = await exported([{ sessionId: a, cliSessionId: CLI_A }, { sessionId: b, cliSessionId: CLI_B }], root);
    expect(out).toEqual({ sent: 2, bytes: expect.any(Number), missing: [], tooLarge: [] });
    // Redacted before it leaves the M5.
    expect(stream.toString("utf8")).not.toContain(PRINTED);

    const asked: string[] = [];
    const got = await importTranscripts(pieces(stream), async (id, cli) => (asked.push(`${id}/${cli}`), true), none);
    expect(got).toMatchObject({ kept: 2, keptSessions: [a, b], refused: [], unsent: [], complete: true });
    expect(asked).toEqual([`${a}/${CLI_A}`, `${b}/${CLI_B}`]);
    const kept = (await readTranscript(a, CLI_A))!.toString("utf8");
    expect(kept.split("\n")[0]).toBe(line("u-1", "hello"));
    expect(JSON.parse(kept.split("\n")[1]).message.content[0].content).toBe("key [redacted: AWS access key …4567]");
    expect((await readTranscript(b, CLI_B))!.toString("utf8")).toBe(`${line("u-3", "there")}\n`);
  });

  it("redacts again with the hub's rules as it keeps one", async () => {
    const a = sid();
    const stream = Buffer.concat([frame(a, CLI_A, Buffer.from(`${line("u-1", PRINTED)}\n`)), endFrame(1)]);
    const rules = await currentRules();
    const got = await importTranscripts(pieces(stream, 4096), async () => true, (t) => redactJsonl(t, rules).text);
    expect(got.kept).toBe(1);
    expect((await readTranscript(a, CLI_A))!.toString("utf8")).not.toContain(PRINTED);
  });

  it("names a session with no transcript on the disk, and sends nothing for it", async () => {
    const a = sid();
    const { out, stream } = await exported([{ sessionId: a, cliSessionId: CLI_A }], projects({}));
    expect(out).toMatchObject({ sent: 0, missing: [a] });
    // Named in the end frame too, so the hub holds it by name (AFK-3342).
    expect(stream.toString("utf8")).toBe(`{"end":0,"missing":["${a}"],"tooLarge":[]}\n`);
    const got = await importTranscripts(pieces(stream), async () => true, none);
    expect(got).toMatchObject({ kept: 0, complete: true, unsent: [{ session: a, why: "the old board had no transcript for it" }] });
  });

  it("refuses a session the store lacks, and one whose bytes don't match their hash", async () => {
    const unknown = sid();
    const bent = sid();
    const good = sid();
    const tampered = frame(bent, CLI_A, Buffer.from("aaaa\n"));
    tampered[tampered.length - 2] = "b".charCodeAt(0);
    const stream = Buffer.concat([frame(unknown, CLI_A, Buffer.from("x\n")), tampered, frame(good, CLI_B, Buffer.from("y\n")), endFrame(3)]);
    const got = await importTranscripts(pieces(stream), async (id) => id !== unknown, none);
    expect(got.kept).toBe(1);
    expect(got.complete).toBe(true);
    expect(got.refused.map((r) => r.session)).toEqual([unknown, bent]);
    expect(await readTranscript(unknown, CLI_A)).toBeNull();
    expect(await readTranscript(bent, CLI_A)).toBeNull();
    expect((await readTranscript(good, CLI_B))!.toString("utf8")).toBe("y\n");
  });

  it("keeps only the frames that came whole from a stream cut short, and says so", async () => {
    const first = sid();
    const cut = sid();
    const whole = Buffer.concat([frame(first, CLI_A, Buffer.from("one\n")), frame(cut, CLI_B, Buffer.from("two, and more\n")), endFrame(2)]);
    const got = await importTranscripts(pieces(whole.subarray(0, whole.length - endFrame(2).length - 5)), async () => true, none);
    expect(got).toMatchObject({ kept: 1, complete: false });
    expect(await readTranscript(first, CLI_A)).not.toBeNull();
    expect(await readTranscript(cut, CLI_B)).toBeNull();
  });

  it("is not complete where the end frame counts fewer than were sent", async () => {
    const got = await importTranscripts(pieces(Buffer.concat([frame(sid(), CLI_A, Buffer.from("x\n")), endFrame(2)])), async () => true, none);
    expect(got.complete).toBe(false);
  });

  it("refuses a stream that is not frames without keeping anything", async () => {
    const got = await importTranscripts(pieces(Buffer.from("x".repeat(10_000))), async () => true, none);
    expect(got).toMatchObject({ kept: 0, complete: false });
  });

  it("indexes the newest copy of a conversation resumed under another directory", () => {
    const root = projects({ [`old/${CLI_A}.jsonl`]: "old\n", [`new/${CLI_A}.jsonl`]: "new\n" });
    utimesSync(path.join(root, "old", `${CLI_A}.jsonl`), new Date(1_000_000), new Date(1_000_000));
    expect(indexTranscripts(root).get(CLI_A)).toBe(path.join(root, "new", `${CLI_A}.jsonl`));
  });
});

/* The export waits for the M5's board to stop (AFK-3356): the moved mark
   stands, and no session is live to outgrow what it carries. */
describe("what holds the export back (AFK-3356)", () => {
  const mark = { hub: "https://hub.example.com", at: "2026-10-28T18:00:00.000Z", by: "Sam" };
  const midTurn = { id: "s-1", ref: "AFK-1", title: "A Do mid-turn", status: "running" };
  const waiting = { id: "s-2", ref: null, title: "A chat", status: "idle on a background task" };

  it("refuses on an unmarked store, naming the stop command", () => {
    const hold = exportHold(null, [], null);
    expect(hold.refusals).toEqual([
      "no moved mark in this store, so its board may still be serving: run the switch's stop (scripts/switch-off-m5.mts) first",
    ]);
    expect(hold.warnings).toEqual([]);
  });

  it("refuses naming each session live, mid-turn or idle on a background task, even with the mark", () => {
    expect(exportHold(mark, [midTurn, waiting], null)).toEqual({
      refusals: ["AFK-1 (running) would lose its later turns: A Do mid-turn", "s-2 (idle on a background task) would lose its later turns: A chat"],
      warnings: [],
    });
  });

  it("lets a marked store with nothing live through", () => {
    expect(exportHold(mark, [], null)).toEqual({ refusals: [], warnings: [] });
  });

  it("skips the mark with a warning for --session, a rehearsal's shape, but still refuses a named session that is live", () => {
    const hold = exportHold(null, [midTurn, waiting], ["s-1", "s-3"]);
    expect(hold.refusals).toEqual(["AFK-1 (running) would lose its later turns: A Do mid-turn"]);
    expect(hold.warnings).toEqual([
      "⚠ no moved mark in this store, so its board may still be serving: carrying only the sessions --session names",
    ]);
    expect(exportHold(null, [waiting], ["s-1"])).toEqual({ refusals: [], warnings: hold.warnings });
    expect(exportHold(mark, [waiting], ["s-1"])).toEqual({ refusals: [], warnings: [] });
  });
});
