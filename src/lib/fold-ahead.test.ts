import { beforeEach, describe, expect, it, vi } from "vitest";
import { appendSessionEvent, createSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { redactEvent } from "@/lib/redact-read";
import { makeRules } from "@/lib/redaction";
import { slimEvent } from "@/lib/slim-event";
import { FOLD_PAGE, headOf, RESULT_HEAD, foldJson, foldKept, foldOf, keptFolds, setFoldBytes, setFoldSlice, TAIL_EVENTS, tailOf } from "@/lib/fold-cache";
import { longExplorationEvents, seedTranscript } from "@/lib/hub-seed-long-exploration";
import { connection } from "@/lib/store/bound/connection";
import { readsWholeResult, Transcript, type Item } from "@/lib/transcript";

/**
 * A cold fold reads the page after the one it applies (AFK-15279), and a
 * long session's newest rows are folded apart from it. The store's reads and
 * each event's turn are noted in order here, since which waits on which is
 * the change.
 */

const steps = vi.hoisted(() => ({ log: [] as string[], fail: null as string | null, lines: [] as string[] }));
vi.mock("@/lib/store/bound/sessions", async (original) => {
  const real = await original<typeof import("@/lib/store/bound/sessions")>();
  return {
    ...real,
    sessionEventRows: (id: string, from: number, limit: number) => {
      steps.log.push("read");
      if (steps.fail && steps.log.filter((s) => s === "read").length === 2) return Promise.reject(new Error(steps.fail));
      return real.sessionEventRows(id, from, limit);
    },
  };
});
vi.mock("@/lib/slim-event", async (original) => {
  const real = await original<typeof import("@/lib/slim-event")>();
  return {
    ...real,
    slimEvent: (e: Parameters<typeof real.slimEvent>[0]) => {
      steps.log.push("apply");
      return real.slimEvent(e);
    },
  };
});
vi.mock("@/lib/log", async (original) => {
  const real = await original<typeof import("@/lib/log")>();
  return { ...real, log: { ...real.log, info: (module: string, line: string) => void steps.lines.push(`${module}: ${line}`) } };
});

beforeEach(() => {
  steps.log.length = 0;
  steps.lines.length = 0;
  steps.fail = null;
});

async function seeded(n: number): Promise<string> {
  const session = await createSession("todo", crypto.randomUUID(), "A long one");
  await seedTranscript(connection.db, session.id, Array.from({ length: n }, (_, i) => ({ type: "user_input", payload: { text: `turn ${i}` } })), new Date("2026-01-05T09:00:00.000Z"));
  return session.id;
}

/** The session's log folded an event at a time, each read under every pattern with nothing passed over, and each long result held to its head as a fold holds it. */
async function plainFold(id: string): Promise<Item[]> {
  const rules = { ...makeRules([]), might: null };
  const t = new Transcript();
  for (const e of await listSessionEvents(id)) t.apply(redactEvent(slimEvent(e), rules));
  const cut = (i: Item): Item => (i.kind === "tool" && i.result && i.result.length > RESULT_HEAD && !readsWholeResult(i.name) ? { ...i, result: headOf(i.result, RESULT_HEAD, i.result.length) } : i);
  return JSON.parse(JSON.stringify(t.snapshot().items.map(cut)));
}

describe("a cold fold's next page", () => {
  it("is asked for before the page ahead of it is applied, one page at most", async () => {
    const id = await seeded(FOLD_PAGE * 2 + 3);
    await foldOf(id);
    const runs = steps.log.reduce<[string, number][]>((out, s) => {
      if (out.at(-1)?.[0] === s) out.at(-1)![1]++;
      else out.push([s, 1]);
      return out;
    }, []);
    expect(runs).toEqual([["read", 2], ["apply", FOLD_PAGE], ["read", 1], ["apply", FOLD_PAGE + 3]]);
  });

  it("fails the fold once where its read fails while this page is applied, and the next fold goes on from there", async () => {
    const id = await seeded(FOLD_PAGE + 40);
    const unhandled: unknown[] = [];
    const note = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", note);
    // The thread goes back after every event, so the failed read has turns to be seen in.
    setFoldSlice(0);
    try {
      steps.fail = "the store went away";
      await expect(foldOf(id)).rejects.toThrow("the store went away");
      expect(steps.log.filter((s) => s === "apply")).toHaveLength(FOLD_PAGE);
      expect(unhandled).toEqual([]);
      steps.fail = null;
      steps.log.length = 0;
      const read = await foldOf(id);
      // Only what the first never reached.
      expect(steps.log.filter((s) => s === "apply")).toHaveLength(40);
      expect(JSON.parse(await foldJson(read)).items).toEqual(await plainFold(id));
    } finally {
      process.off("unhandledRejection", note);
      setFoldSlice();
    }
  });
});

describe("a long exploration", () => {
  async function exploration(n: number): Promise<string> {
    const session = await createSession("todo", crypto.randomUUID(), "A long exploration");
    await seedTranscript(connection.db, session.id, longExplorationEvents(n), new Date("2026-01-05T09:00:00.000Z"));
    // A secret near the end, for the fold and its tail alike.
    await appendSessionEvent(session.id, "sdk", { type: "assistant", message: { content: [{ type: "text", text: `the key is ${["ksk", "_", "Fk3QmZp9wB7xLr2Tn8Vc", "Yd4H"].join("")}` }] } });
    return session.id;
  }

  it("folds cold to the items its events fold to one at a time, no string passed over", async () => {
    const id = await exploration(1_200);
    const read = await foldOf(id);
    const items = JSON.parse(await foldJson(read)).items;
    expect(items).toEqual(await plainFold(id));
    expect(JSON.stringify(items)).toContain("[redacted: Kiro key …Yd4H]");
  });

  it("says in the log how long a fold from the top took, once, and nothing of one that went on from a kept fold", async () => {
    const id = await exploration(600);
    await foldOf(id);
    const events = (await listSessionEvents(id)).length;
    expect(steps.lines).toEqual([expect.stringMatching(new RegExp(`^fold-cache: folded ${id} from the top: ${events} events in \\d+ ms, \\d+ ms of it waiting on the store and \\d+ ms redacting$`))]);
    const later = Array.from({ length: FOLD_PAGE + 1 }, (_, i) => ({ type: "user_input" as const, payload: { text: `later ${i}` } }));
    await seedTranscript(connection.db, id, later, new Date("2026-01-06T09:00:00.000Z"));
    await foldOf(id);
    // Nor of one a single page holds.
    await foldOf(await seeded(FOLD_PAGE - 1));
    expect(steps.lines).toHaveLength(1);
  });

  it("has its newest rows ahead of the fold: the fold's own last rows, redacted, and nothing kept", async () => {
    const id = await exploration(1_200);
    const kept = keptFolds();
    const tail = JSON.parse(JSON.stringify(await tailOf(id))) as Item[];
    expect(keptFolds()).toEqual(kept);
    expect(await foldKept(id)).toBe(false);
    // No more than its newest events were read.
    expect(steps.log).toEqual(Array.from({ length: TAIL_EVENTS }, () => "apply"));
    const items = JSON.parse(await foldJson(await foldOf(id))).items as Item[];
    expect(await foldKept(id)).toBe(true);
    expect(tail.length).toBeGreaterThan(20);
    expect(tail.length).toBeLessThan(items.length / 2);
    expect(tail).toEqual(items.slice(-tail.length));
    expect(JSON.stringify(tail)).toContain("[redacted: Kiro key …Yd4H]");
  });

  it("leaves a run of people's messages its newest events begin in to the fold, and sends none where they are all people's", async () => {
    const people = await seeded(TAIL_EVENTS + 50);
    expect(await tailOf(people)).toEqual([]);
    await appendSessionEvent(people, "sdk", { type: "assistant", message: { content: [{ type: "text", text: "the reply" }] } });
    await appendSessionEvent(people, "user_input", { text: "and then" });
    expect((await tailOf(people)).map((i) => ("text" in i ? i.text : i.kind))).toEqual(["the reply", "and then"]);
  });

  it("is not kept where it is past the folds' budget, so its next opening has its newest rows ahead too", async () => {
    const id = await exploration(300);
    setFoldBytes(1);
    try {
      await foldOf(id);
      expect(await foldKept(id)).toBe(false);
    } finally {
      setFoldBytes();
    }
  });
});
