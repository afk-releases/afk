import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { carryDir, carryScript, fromCarry, parseReadings, READINGS_MAX } from "./check-readings";
import { fakeDate } from "./fake-date.fixture";

/**
 * A readings file read whole (AFK-10240), and a carry taken apart: the
 * readings by their count from its end, so a report that isn't UTF-8 can't
 * move them, and a carry afk can't read leaves both unread, never half.
 */

describe("a readings file (AFK-10240)", () => {
  it("reads each reading, with what it left out as null", () => {
    expect(parseReadings('{"readings": [{"name": "p95", "value": 412, "unit": "ms", "better": "lower"}, {"name": "pass rate", "value": 1, "target": 0.98}]}')).toEqual({
      readings: [
        { name: "p95", value: 412, unit: "ms", target: null, better: "lower" },
        { name: "pass rate", value: 1, unit: null, target: 0.98, better: null },
      ],
    });
    expect(parseReadings('{"readings": []}')).toEqual({ readings: [] });
  });

  it("goes unread whole, saying why, where any reading breaks the shape", () => {
    const one = (r: object) => parseReadings(JSON.stringify({ readings: [{ name: "a", value: 1 }, r] }));
    expect(one({ name: "a", value: 2 })).toEqual({ unread: "reading 2's name is another reading's too" });
    expect(one({ name: "", value: 2 })).toEqual({ unread: "reading 2's name isn't a string of 1 to 120 characters" });
    expect(one({ name: "b", value: 2, better: "up" })).toEqual({ unread: `reading 2's better isn't "higher" or "lower"` });
    expect(one({ name: "b", value: 2, target: "0.9" })).toEqual({ unread: "reading 2's target isn't a finite number" });
    expect(one({ name: "b", value: 2, unit: "u".repeat(41) })).toEqual({ unread: "reading 2's unit isn't a string of at most 40 characters" });
    expect(one([1])).toEqual({ unread: "reading 2 isn't an object" });
    const many = { readings: Array.from({ length: READINGS_MAX + 1 }, (_, i) => ({ name: `r${i}`, value: i })) };
    expect(parseReadings(JSON.stringify(many))).toEqual({ unread: "the file holds 201 readings, past the 200 afk keeps" });
    expect(parseReadings("[]")).toEqual({ unread: `the file isn't an object whose "readings" is a list` });
  });
});

describe("a check's carry (AFK-10240)", () => {
  const carry = (report: Buffer | null, readings: string | null, code = "0") =>
    Buffer.concat([
      Buffer.from(`afk-carry 1\ncode ${code}\nreport ${report ? report.length : "none"}\nreadings ${readings === null ? "none" : Buffer.byteLength(readings)}\n`),
      report ?? Buffer.alloc(0),
      Buffer.from(readings ?? ""),
    ]).toString("utf8");

  it("takes the readings from its end, whatever bytes the report before them holds", () => {
    const got = fromCarry({ text: carry(Buffer.from([0xff, 0xfe, 0x41]), '{"readings": []}') }, { readings: "r.json", report: "out.json" });
    expect(got.readings).toEqual({ text: '{"readings": []}' });
    expect(got.timedOut).toBe(false);
    expect("text" in got.report!).toBe(true);
  });

  it("says why each is missing, and leaves out a report the check's cell wouldn't have read", () => {
    expect(fromCarry({ text: carry(null, null, "t") }, { readings: "r.json", report: "out.json" })).toEqual({
      report: { missing: "the check wrote nothing at out.json" },
      readings: { missing: "the check wrote nothing at r.json" },
      timedOut: true,
    });
    expect(fromCarry({ text: carry(null, "{}") }, { readings: "r.json", report: null }).report).toBeNull();
  });

  it("leaves both unread where the carry can't be read or never came", () => {
    for (const text of ["", "not a carry\n", "afk-carry 1\ncode 0\nreport 5\nreadings 900\n{}"]) {
      expect(fromCarry({ text }, { readings: "r.json", report: "out.json" })).toEqual({
        report: { missing: "its readings came back in a carry afk can't read" },
        readings: { missing: "its readings came back in a carry afk can't read" },
        timedOut: false,
      });
    }
    expect(fromCarry({ missing: "the check wrote no report at .afk-carry/x/carry" }, { readings: "r.json", report: null }).readings).toEqual({
      missing: "the check's pod handed back no carry of it (the check wrote no report at .afk-carry/x/carry)",
    });
  });
});

describe("a carried check's own timeout (AFK-13437)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Runs a carried check's command in `sh` under a 1s bound, with `date` held as `mode` says: its exit and whether its carry says it timed out. */
  function runCarried(run: string, mode: "cross" | "nonano") {
    const root = mkdtempSync(path.join(tmpdir(), "afk-carry-"));
    dirs.push(root);
    fakeDate(root, mode);
    const r = spawnSync("sh", ["-c", carryScript({ name: "c", run, readings: "r.json", report: null, timeoutMs: 1000, root })], { cwd: root, env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
    const text = readFileSync(path.join(root, carryDir("c"), "carry"), "utf8");
    return { code: r.status, timedOut: fromCarry({ text }, { readings: "r.json", report: null }).timedOut };
  }

  it("leaves a check that exits 124 by itself untimed where its run crosses a second boundary", () => {
    expect(runCarried("exit 124", "cross")).toEqual({ code: 124, timedOut: false });
  });

  it("says a check past its bound timed out where the image's date reads whole seconds alone", () => {
    expect(runCarried("exec sleep 30", "nonano")).toEqual({ code: 124, timedOut: true });
  }, 20_000);
});
