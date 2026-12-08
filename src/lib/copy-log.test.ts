import { describe, expect, it } from "vitest";
import type { EnvLogsResult } from "./cells/types";
import { OLDER_AGENT, readCopyLog, SCAN_LINES, type CopyLogDeps } from "./copy-log";
import { YIELD_EVERY } from "./hub-log";
import { makeRules } from "./redaction";

/**
 * A copy's log as `read_copy_log` gives it (AFK-13434), on read_hub_log's
 * terms (AFK-4102): every line redacted and People masked before the text
 * filter, a line either fails on withheld, nothing asked without the rules
 * and the people, and an agent from before AFK-13434 read as it answers.
 */

const SECRET = "fixture-copy-secret-7c41d9e2b8";
const rules = makeRules([[SECRET, "fixture copy secret"]]);

function deps(answer: EnvLogsResult | Record<string, unknown>, o: Partial<CopyLogDeps> = {}) {
  const asked: Parameters<CopyLogDeps["ask"]>[0][] = [];
  const d: CopyLogDeps = {
    ask: async (a) => (asked.push(a), answer),
    rules: async () => rules,
    people: async () => ["Ada Fixture"],
    ...o,
  };
  return { d, asked };
}

const fresh = (lines: string[], more: Partial<EnvLogsResult> = {}): EnvLogsResult => ({ logs: true, lines, cut: 0, scanFull: [], errors: [], ...more });

describe("read_copy_log's lines (AFK-13434)", () => {
  it("redacts each line and masks People before the filter, so a filter can't find a secret", async () => {
    const { d } = deps(
      fresh([
        `2026-12-08T20:00:01Z afk-hub-1/afk starter wave told the tech lead of acme, key ${SECRET}`,
        "2026-12-08T20:00:02Z afk-hub-1/afk sign-in by Ada Fixture",
        "2026-12-08T20:00:03Z afk-hub-1/afk ready sweep: nothing to start",
      ]),
    );
    const wave = await readCopyLog({ environment: "do-copy-081d33c-ab12", grep: "STARTER WAVE" }, d);
    expect(wave.lines).toEqual(["2026-12-08T20:00:01Z afk-hub-1/afk starter wave told the tech lead of acme, key [redacted: fixture copy secret …e2b8]"]);
    expect(wave.redacted).toBe(1);
    // A match on the secret's text, or a person's name, finds nothing: the filter reads the line as it is returned.
    expect((await readCopyLog({ environment: "do-copy-081d33c-ab12", grep: SECRET.slice(0, 20) }, d)).lines).toEqual([]);
    expect((await readCopyLog({ environment: "do-copy-081d33c-ab12", grep: "Ada Fixture" }, d)).lines).toEqual([]);
    expect((await readCopyLog({ environment: "do-copy-081d33c-ab12", grep: "[person]" }, d)).lines).toEqual(["2026-12-08T20:00:02Z afk-hub-1/afk sign-in by [person]"]);
  });

  it("keeps the newest lines asked for and counts the rest as cut", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `2026-12-08T20:00:${String(i).padStart(2, "0")}Z afk-hub-1/afk line ${i}`);
    const got = await readCopyLog({ environment: "e", lines: 5 }, deps(fresh(lines)).d);
    expect(got.lines.map((l) => l.split(" ").at(-1))).toEqual(["25", "26", "27", "28", "29"]);
    expect(got.cut).toBe(25);
  });

  it("asks the cell for the pod, the window and read_cell's tail, never the filter", async () => {
    const { d, asked } = deps(fresh([]));
    await readCopyLog({ environment: "e", pod: "afk-hub", minutes: 15, grep: "wave" }, d);
    expect(asked).toEqual([{ pod: "afk-hub", sinceSeconds: 900, tailLines: SCAN_LINES }]);
  });

  it("says what the cell left unread, and redacts its errors too", async () => {
    const got = await readCopyLog(
      { environment: "e" },
      deps(fresh(["2026-12-08T20:00:01Z afk-hub-1/afk up"], { cut: 7, scanFull: ["afk-hub-1/afk"], errors: [{ where: "vcluster-0/syncer", error: `500 ${SECRET}` }] })).d,
    );
    expect(got.unread).toEqual({ lines: 7, containers: ["afk-hub-1/afk"] });
    expect(got.errors).toEqual([{ where: "vcluster-0/syncer", error: "500 [redacted: fixture copy secret …e2b8]" }]);
    expect(got.older).toBeUndefined();
  });

  it("withholds a line the redactor errors on, and counts it", async () => {
    const throwing = { ...rules, matcher: { [Symbol.replace]: () => { throw new Error("bad rule"); } } as unknown as RegExp };
    const got = await readCopyLog({ environment: "e" }, deps(fresh(["2026-12-08T20:00:01Z afk-hub-1/afk a line long enough"]), { rules: async () => throwing }).d);
    expect(got.lines).toEqual([]);
    expect(got.dropped).toBe(1);
  });

  it("gives the event loop turns while it cleans a long answer", async () => {
    const lines = Array.from({ length: SCAN_LINES }, (_, i) => `2026-12-08T20:00:00.${String(i).padStart(4, "0")}Z afk-hub-1/afk line ${i}`);
    let turns = 0;
    let ticking = true;
    const tick = () => {
      if (!ticking) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const got = await readCopyLog({ environment: "e", lines: 1 }, deps(fresh(lines)).d);
    ticking = false;
    expect(got.lines).toEqual([lines.at(-1)]);
    // A pass that never yields lets the ticker run once at most, after the read resolves.
    expect(turns).toBeGreaterThanOrEqual(SCAN_LINES / YIELD_EVERY - 1);
  });

  it("asks the cell nothing without the rules or the people", async () => {
    for (const o of [{ rules: async () => Promise.reject(new Error("no rules")) }, { people: async () => Promise.reject(new Error("no people")) }] as Partial<CopyLogDeps>[]) {
      const { d, asked } = deps(fresh([]), o);
      await expect(readCopyLog({ environment: "e" }, d)).rejects.toThrow(/no (rules|people)/);
      expect(asked).toEqual([]);
    }
  });

  it("says an ended copy has no namespace", async () => {
    await expect(readCopyLog({ environment: "e" }, deps({ missing: "fixture-acme-e" }).d)).rejects.toThrow(/no namespace in its cell/);
  });

  it("reads an older agent's answer, keeping to the pods whose name holds `pod`, and says it is older", async () => {
    const older = {
      lines: ["── afk-hub-1-x-afk-x-vcluster/afk ──", "starter wave told acme", "ready sweep idle", "── afk-integration-pg-0-x-afk-x-vcluster/postgres ──", "starter wave in a pg line"],
    };
    const got = await readCopyLog({ environment: "e", pod: "afk-hub", grep: "starter wave" }, deps(older).d);
    expect(got.lines).toEqual(["afk-hub-1-x-afk-x-vcluster/afk starter wave told acme"]);
    expect(got.older).toBe(OLDER_AGENT);
    expect((await readCopyLog({ environment: "e" }, deps({ lines: ["(no pods in fixture-acme-e)"] }).d)).lines).toEqual([]);
  });
});
