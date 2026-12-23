import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { appendSessionEvent, createSession, listSessionEvents, sessionEventRows } from "@/lib/store/bound/sessions";
import { connection } from "@/lib/store/bound/connection";
import { redactEvent } from "@/lib/redact-read";
import { slimEvent } from "@/lib/slim-event";
import {
  cutLine,
  FOLD_PAGE,
  foldBytesOf,
  foldJson,
  foldJsonParts,
  foldOf,
  foldReads,
  foldResultCharsOf,
  headOf,
  keptBytes,
  keptFolds,
  RESULT_HEAD,
  RESULT_STUB,
  setFoldBytes,
  setFoldResultChars,
  setFoldSlice,
} from "@/lib/fold-cache";
import { currentRules, forgetRules } from "@/lib/redaction-rules";
import { SECRETS_DIR } from "@/lib/repo-path";
import {
  COMMAND_TOOL,
  QUESTIONS_TOOL,
  RESEARCH_TOOLS,
  Transcript,
  WIKI_ATTACHMENT_TOOLS,
  WIKI_PAGE_TOOLS,
  WIKI_SEARCH_TOOLS,
  type Item,
  type TranscriptSnapshot,
} from "@/lib/transcript";

/**
 * The stream route's kept folds (AFK-730): a session's log is read from the
 * top once, and every later viewer is served that fold extended by the tail.
 */

async function seeded(n: number): Promise<string> {
  const session = await createSession("todo", crypto.randomUUID(), "A long one");
  for (let i = 0; i < n; i++) {
    await appendSessionEvent(session.id, "user_input", { text: `turn ${i}` });
  }
  return session.id;
}

/** The fold as it would be made from scratch, for comparison. */
async function fresh(id: string): Promise<TranscriptSnapshot> {
  const t = new Transcript();
  for (const e of await listSessionEvents(id)) t.apply(e);
  return JSON.parse(JSON.stringify(t.snapshot()));
}

/** The fold's snapshot as JSON, as the stream sends it. */
async function jsonOf(id: string): Promise<string> {
  return foldJson(await foldOf(id));
}

describe("the kept folds", () => {
  it("serves a second viewer the same fold without its log", async () => {
    const id = await seeded(5);
    const first = await foldOf(id);
    const reads = foldReads();
    const second = await foldOf(id);
    expect(await foldJson(second)).toBe(await foldJson(first));
    expect(second.seq).toBe(first.seq);
    expect(JSON.parse(await foldJson(second))).toEqual(await fresh(id));
    // One read of the tail since, which is empty, and not a read of the log.
    expect(foldReads() - reads).toBe(1);
  });

  it("extends a kept fold by what was written since, as a fold from the top would be", async () => {
    const id = await seeded(3);
    await foldOf(id);
    await appendSessionEvent(id, "user_input", { text: "later" });
    const extended = JSON.parse(await jsonOf(id));
    expect(extended).toEqual(await fresh(id));
    expect(extended.items).toHaveLength(4);
  });

  it("extends one viewer at a time, so two arriving together fold the tail once", async () => {
    const id = await seeded(3);
    await foldOf(id);
    await appendSessionEvent(id, "user_input", { text: "tail" });
    const [a, b] = await Promise.all([foldOf(id), foldOf(id)]);
    expect(a.seq).toBe(b.seq);
    // Applied twice, the tail would be two rows.
    expect(b.items.filter((i) => "text" in i && i.text === "tail")).toHaveLength(1);
    expect(JSON.parse(await foldJson(b))).toEqual(await fresh(id));
  });

  it("keeps the most recently served, and lets the oldest go once their size passes the budget", async () => {
    const first = await seeded(1);
    const was = keptBytes();
    await foldOf(first);
    const one = keptBytes() - was;
    // Room for three folds the size of this one.
    setFoldBytes(one * 3 + 1);
    try {
      const later: string[] = [];
      for (let i = 0; i < 3; i++) {
        later.push(await seeded(1));
        await foldOf(later[i]);
      }
      expect(keptFolds()).not.toContain(first);
      expect(keptFolds().slice(-3)).toEqual(later);
    } finally {
      setFoldBytes();
    }
  });

  it("keeps an eighth of the heap V8 gives the process, and no count of sessions (AFK-8997)", async () => {
    expect(foldBytesOf(2_348_810_240)).toBe(293_601_280);
    // Forty folds, past the 32 it once kept, all kept where their size fits.
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      ids.push(await seeded(1));
      await foldOf(ids[i]);
    }
    expect(keptFolds()).toEqual(expect.arrayContaining(ids));
  });

  it("folds the events as the redaction rules read them, never as stored (AFK-994)", async () => {
    const id = await seeded(1);
    await appendSessionEvent(id, "user_input", { text: "my key is sk_test_51Habcdefghijklmnop4f2a" }); // gitleaks:allow
    const json = await jsonOf(id);
    expect(json).not.toContain("sk_test_51H");
    expect(json).toContain("[redacted: stripe test key …4f2a]");
    expect(JSON.parse(json).redactions).toBe(1);
    // Nothing stored was rewritten.
    expect(JSON.stringify(await listSessionEvents(id))).toContain("sk_test_51H");
  });

  it("folds again from the top when the rules change: a secret afk holds later is taken out of old history", async () => {
    const id = await seeded(1);
    const secret = `held-later-${crypto.randomUUID()}`;
    await appendSessionEvent(id, "user_input", { text: `printed ${secret}` });
    forgetRules();
    expect(await jsonOf(id)).toContain(secret);
    const file = path.join(SECRETS_DIR, `fold-cache-test-${crypto.randomUUID()}`);
    mkdirSync(SECRETS_DIR, { recursive: true });
    writeFileSync(file, secret);
    try {
      forgetRules();
      const reads = foldReads();
      const json = await jsonOf(id);
      expect(json).not.toContain(secret);
      expect(json).toContain("[redacted: afk secret");
      // One read, and of the whole log: the kept fold was made under the old rules.
      expect(foldReads() - reads).toBe(1);
      expect(JSON.parse(json).items).toHaveLength(2);
    } finally {
      rmSync(file, { force: true });
      forgetRules();
    }
  });

  it("folds a log longer than a page a page at a time, giving the thread back between events (AFK-11490)", async () => {
    const id = await seeded(FOLD_PAGE * 2 + 3);
    setFoldSlice(0);
    try {
      let turns = 0;
      const tick = () => {
        turns++;
        if (!done) setImmediate(tick);
      };
      let done = false;
      setImmediate(tick);
      const reads = foldReads();
      const read = await foldOf(id);
      done = true;
      expect(read.items).toHaveLength(FOLD_PAGE * 2 + 3);
      expect(foldReads() - reads).toBe(3);
      // With no slice, the thread goes back after every event: other work ran between them.
      expect(turns).toBeGreaterThanOrEqual(FOLD_PAGE * 2);
      expect(JSON.parse(await foldJson(read))).toEqual(await fresh(id));
    } finally {
      setFoldSlice();
    }
  });

  it("writes the snapshot's JSON in pieces between turns of the thread, the pieces joined being the snapshot (AFK-11490)", async () => {
    const id = crypto.randomUUID();
    const session = await createSession("todo", id, "Wide rows");
    const wide = "w".repeat(100_000);
    for (let i = 0; i < 6; i++) await appendSessionEvent(session.id, "user_input", { text: `${i} ${wide}` });
    const read = await foldOf(session.id);
    let turns = 0;
    let done = false;
    const tick = () => {
      turns++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    const parts: string[] = [];
    for await (const part of foldJsonParts(read, 0)) parts.push(part);
    done = true;
    expect(parts.length).toBeGreaterThan(1);
    expect(turns).toBeGreaterThanOrEqual(5);
    expect(JSON.parse(parts.join(""))).toEqual(await fresh(session.id));
    // A fold with no rows is still the snapshot.
    expect(JSON.parse(await foldJson({ seq: 0, items: [], rest: "{}", cuts: new Map() }))).toEqual({ items: [] });
  });
});

/** A tool call and its result, as the CLI writes them; the result before the call where `orphan`. */
async function aCall(sessionId: string, call: { toolId: string; name: string; text: string; orphan?: boolean }) {
  const { toolId, name, text } = call;
  const use = { type: "assistant", message: { content: [{ type: "tool_use", id: toolId, name, input: {} }] } };
  const result = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolId, content: [{ type: "text", text }] }] } };
  for (const m of call.orphan ? [result, use] : [use, result]) await appendSessionEvent(sessionId, "sdk", m);
}

const resultOf = (items: readonly Item[], toolId: string) => {
  const row = items.find((i) => i.kind === "tool" && i.toolId === toolId);
  return row?.kind === "tool" ? row.result : undefined;
};

describe("a long session's results (AFK-11515)", () => {
  it("holds a result past its head to the head, saying how much it left out in words naming no tool", async () => {
    const { id } = await createSession("todo", crypto.randomUUID(), "Long results");
    const long = "a".repeat(RESULT_HEAD) + "b".repeat(50_000);
    await aCall(id, { toolId: "t1", name: "mcp__harness__query_history", text: long });
    await aCall(id, { toolId: "t2", name: "Bash", text: "short" });
    const read = await foldOf(id);
    expect(resultOf(read.items, "t1")).toBe("a".repeat(RESULT_HEAD) + cutLine(50_000));
    expect(cutLine(50_000)).toBe("\n\n[afk left out 50,000 more characters of this result, to keep a long session's transcript light]");
    expect(cutLine(50_000)).not.toMatch(/read_session|mcp__|tool/);
    expect(resultOf(read.items, "t2")).toBe("short");
    // The seq of the event it was cut from, for read_session to read it whole.
    const events = await listSessionEvents(id);
    expect(read.cuts.get("t1")).toBe(events[1].seq);
    expect(read.cuts.has("t2")).toBe(false);
  });

  it("holds whole every result whose rows read it, by the parsers' own names, and an orphan; Artifact's is cut", async () => {
    const { id } = await createSession("todo", crypto.randomUUID(), "Parsed results");
    const long = "x".repeat(RESULT_HEAD + 1_000);
    const whole = [
      QUESTIONS_TOOL,
      COMMAND_TOOL,
      "mcp__harness__publish_design",
      "mcp__docs__publish_design",
      ...RESEARCH_TOOLS,
      ...WIKI_SEARCH_TOOLS,
      ...WIKI_PAGE_TOOLS,
      ...WIKI_ATTACHMENT_TOOLS,
    ];
    for (const [i, name] of whole.entries()) await aCall(id, { toolId: `w${i}`, name, text: long });
    await aCall(id, { toolId: "orphan", name: "Bash", text: long, orphan: true });
    await aCall(id, { toolId: "artifact", name: "Artifact", text: `Published at https://example.test/page\n${long}` });
    const read = await foldOf(id);
    for (const i of whole.keys()) expect(resultOf(read.items, `w${i}`)).toBe(long);
    expect(resultOf(read.items, "orphan")).toBe(long);
    expect(resultOf(read.items, "artifact")?.endsWith(cutLine(long.length + 39 - RESULT_HEAD))).toBe(true);
    expect([...read.cuts.keys()]).toEqual(["artifact"]);
  });

  it("shrinks the oldest results to a stub once the fold's results pass their budget, the newest held to their heads", async () => {
    const { id } = await createSession("todo", crypto.randomUUID(), "Many results");
    for (let i = 0; i < 6; i++) await aCall(id, { toolId: `r${i}`, name: "Read", text: String(i).repeat(RESULT_HEAD * 2) });
    setFoldResultChars(RESULT_HEAD * 2);
    try {
      const read = await foldOf(id);
      for (let i = 0; i < 4; i++) expect(resultOf(read.items, `r${i}`)).toBe(String(i).repeat(RESULT_STUB) + cutLine(RESULT_HEAD * 2 - RESULT_STUB));
      for (const i of [4, 5]) expect(resultOf(read.items, `r${i}`)).toBe(String(i).repeat(RESULT_HEAD) + cutLine(RESULT_HEAD));
      expect(read.cuts.size).toBe(6);
      // A snapshot restored goes on with the same rows.
      expect(Transcript.from(JSON.parse(await foldJson(read))).items).toEqual(JSON.parse(JSON.stringify(read.items)));
    } finally {
      setFoldResultChars();
    }
  });

  it("is a 128th of the heap: 18,350,080 characters of the leader's 2,240 MiB", () => {
    expect(foldResultCharsOf(2_348_810_240)).toBe(18_350_080);
  });

  it("keeps about its results' heads once collected, a kept fold of long results holding none of them whole", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const { id } = await createSession("todo", crypto.randomUUID(), "Heavy results");
    // 60 results of 400,000 characters, an em dash in each so each is two bytes a character: 46 MiB whole.
    const results = 60;
    for (let i = 0; i < results; i++) await aCall(id, { toolId: `h${i}`, name: "mcp__harness__read_doc", text: `${i}—${"y".repeat(400_000)}` });
    collect();
    collect();
    const before = getHeapStatistics().used_heap_size;
    const read = await foldOf(id);
    expect(keptFolds()).toContain(id);
    const items = read.items.length;
    // The store's driver holds the rows of its last read until the next, so another read lets the fold's go.
    await listSessionEvents(crypto.randomUUID());
    collect();
    collect();
    const retained = getHeapStatistics().used_heap_size - before;
    // Their heads are 60 × 16,000 characters at two bytes, 1.8 MiB; held whole, in the rows or the transcript's map, 46 MiB.
    expect(items).toBe(results);
    expect(retained).toBeLessThan(8 * 1024 * 1024);
  });

  it("makes each head a string of its own, never a view that keeps the whole result", () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const measure = () => {
      collect();
      collect();
      return getHeapStatistics().used_heap_size;
    };
    const before = measure();
    const heads: string[] = [];
    // Each whole is a fresh string, as JSON.parse makes it: 400,000 characters at two bytes, 46 MiB for the 60.
    for (let i = 0; i < 60; i++) heads.push(headOf(JSON.parse(JSON.stringify(`${i}—${"y".repeat(400_000)}`)), RESULT_HEAD, 400_002));
    const held = measure() - before;
    expect(heads.every((h) => h.length === RESULT_HEAD + cutLine(400_002 - RESULT_HEAD).length)).toBe(true);
    // The heads alone are 60 × 16,000 characters at two bytes, 1.8 MiB; as views they kept 46 MiB.
    expect(held).toBeLessThan(8 * 1024 * 1024);
  });

  it("counts what the fold holds, so a fold of long results is kept, its count at or above what it holds", async () => {
    const { id } = await createSession("todo", crypto.randomUUID(), "Kept long results");
    for (let i = 0; i < 20; i++) await aCall(id, { toolId: `k${i}`, name: "Bash", text: "z".repeat(200_000) });
    const was = keptBytes();
    await foldOf(id);
    const counted = keptBytes() - was;
    expect(keptFolds()).toContain(id);
    // The stored events are about 4 MB; the fold holds 20 heads of 16,000 characters.
    expect(counted).toBeGreaterThanOrEqual(20 * RESULT_HEAD * 2);
    expect(counted).toBeLessThan(2 * 1024 * 1024);
  });
});

/**
 * A cold fold's read (AFK-14905): the pictures and `tool_use_result` an SDK
 * user message carries stay in the store, and the fold is what reading them
 * whole and slimming them made.
 */
describe("a cold fold of a session holding pictures", () => {
  const PNG = "iVBORw0KGgo" + "A".repeat(60_000);
  const picture = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });

  /** A session with pictures in results and in a message, `tool_use_result`s, and rows that only name an image. */
  async function pictured(): Promise<string> {
    const { id } = await createSession("todo", crypto.randomUUID(), "Pictures");
    await appendSessionEvent(id, "user_input", { text: "show me an image" });
    await appendSessionEvent(id, "sdk", {
      type: "assistant",
      message: { content: [{ type: "text", text: "an image, then a Read" }, { type: "tool_use", id: "d1", name: "mcp__harness__read_design", input: { design: "x" } }] },
    });
    await appendSessionEvent(id, "sdk", {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "d1", content: [{ type: "text", text: "boards: 2" }, picture(PNG), picture(PNG)] }] },
      tool_use_result: [{ type: "text", text: "boards: 2" }, picture(`${PNG}x`)],
    });
    // An input whose keys jsonb would sort, naming an image: the fold keeps it as it stands.
    await appendSessionEvent(id, "sdk", {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { zeta: "image", alpha: 1, mid: { b: 1, a: 2 } } }] },
    });
    await appendSessionEvent(id, "sdk", {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: [picture(PNG)] }] },
      tool_use_result: { type: "image", file: { base64: PNG, type: "image/png", originalSize: 60_011 } },
    });
    await appendSessionEvent(id, "sdk", {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "pasted" }, picture(PNG)] },
    });
    await appendSessionEvent(id, "sdk", { type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "ls", description: "List" } }] } });
    await appendSessionEvent(id, "sdk", {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: "a.txt", is_error: false }] },
      tool_use_result: { stdout: "a.txt", stderr: "", interrupted: false },
    });
    // A user message whose `type` isn't its first key comes whole, and is slimmed as the fold reads it.
    await appendSessionEvent(id, "sdk", {
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: "late type" }, picture(PNG)] }] },
      type: "user",
    });
    // A row holding a \u0000 escape, which jsonb refuses: written as rows stored before AFK-653 were.
    await connection.db
      .prepare("INSERT INTO session_events (session_id, type, payload) VALUES (?, 'sdk', ?::json)")
      .run(
        id,
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: "nul \u0000 here" }, picture(PNG)] }] },
          tool_use_result: [picture(PNG)],
        }),
      );
    return id;
  }

  /** The snapshot main made: every event read whole, then slimmed and redacted, then applied. */
  async function readWhole(id: string): Promise<string> {
    const rules = await currentRules();
    const t = new Transcript();
    for (const e of await listSessionEvents(id)) t.apply(redactEvent(slimEvent(e), rules));
    const { items, ...rest } = t.snapshot();
    return foldJson({ seq: 0, items, rest: JSON.stringify(rest), cuts: new Map() });
  }

  it("folds to the same bytes as reading every event whole, the read taking no picture's bytes and no tool_use_result", async () => {
    const id = await pictured();
    const rows = await sessionEventRows(id, 0, 100);
    expect(rows).toHaveLength(10);
    // Only the row jsonb can't read, and the one not starting as a user message, come whole.
    const heavy = rows.filter((r) => r.payload.includes(PNG) || r.payload.includes("tool_use_result"));
    expect(heavy.map((r) => [r.payload.includes("u0000"), r.payload.includes("late type")])).toEqual([[false, true], [true, false]]);
    // Those rows' three pictures, and a few kilobytes besides, of the nine pictures stored.
    expect(rows.reduce((n, r) => n + r.payload.length, 0)).toBeLessThan(3 * PNG.length + 5_000);
    // Every other row is the text the store holds, keys in their order.
    const stored = await listSessionEvents(id);
    for (const at of [0, 1, 3, 6]) expect(JSON.parse(rows[at].payload)).toEqual(stored[at].payload);
    expect(rows[3].payload).toContain('{"zeta":"image","alpha":1,"mid":{"b":1,"a":2}}');

    const json = await jsonOf(id);
    expect(json).toBe(await readWhole(id));
    expect(json).not.toContain("iVBORw0KGgo");
    expect(json).toContain("boards: 2\\n[image]\\n[image]");
  });
});
