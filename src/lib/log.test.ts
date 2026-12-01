import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLine, LINE_FIELDS, log, REPLICA, routeConsole } from "./log";
import { makeRules } from "./redaction";
import { withRequestNote } from "./request-note";

// Built so the secret scan doesn't take it for a key; the patterns do.
const FAKE_AWS_KEY = ["AKIA", "BOGUSBOGUS234567"].join("");
const NOW = new Date("2026-10-30T04:00:00.000Z");

const g = globalThis as typeof globalThis & { __afkRedactionRules?: unknown };

/** What one call writes, on stdout and stderr, as lines. */
function written(fn: () => void): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const o = vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
  const e = vi.spyOn(process.stderr, "write").mockImplementation((s) => (err.push(String(s)), true));
  try {
    fn();
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
  return { out, err };
}

describe("afk's server log (AFK-2224)", () => {
  const format = process.env.AFK_LOG_FORMAT;
  const held = g.__afkRedactionRules;
  afterEach(() => {
    if (format === undefined) delete process.env.AFK_LOG_FORMAT;
    else process.env.AFK_LOG_FORMAT = format;
    g.__afkRedactionRules = held;
  });

  it("writes one JSON object per line with AFK_LOG_FORMAT=json, carrying the line's fields and the call's", () => {
    const line = JSON.parse(formatLine("warn", "lander", "main moved", { landing: "l1", level: "theirs", n: BigInt(2) }, { json: true, now: NOW, request: "req-0123456789" }));
    expect(line).toEqual({ time: NOW.toISOString(), level: "warn", module: "lander", message: "main moved", replica: REPLICA, request: "req-0123456789", landing: "l1", n: "2" });
    expect(Object.keys(JSON.parse(formatLine("info", "m", "x", undefined, { json: true })))).toEqual(LINE_FIELDS.filter((f) => f !== "request"));
  });

  it("writes an error as its name, message and stack", () => {
    const e = new TypeError("no such row");
    const line = JSON.parse(formatLine("error", "store", "a read failed", { error: e }, { json: true, now: NOW }));
    expect(line.error).toEqual({ name: "TypeError", message: "no such row", stack: e.stack });
  });

  it("still writes a line whose fields can't be written as JSON", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(JSON.parse(formatLine("info", "m", "x", { cycle }, { json: true, now: NOW }))).toMatchObject({ module: "m", message: "x" });
  });

  it("writes plain `[afk] <module>: <message>` lines otherwise, an error's stack below", () => {
    expect(formatLine("info", "leader", "pod-a leads", undefined, { json: false })).toBe("[afk] leader: pod-a leads");
    expect(formatLine("info", "cells", "joined", { cell: "c1", n: 3 }, { json: false })).toBe("[afk] cells: joined cell=c1 n=3");
    const e = new Error("boom");
    expect(formatLine("error", "boot", "the park sweep failed", { error: e }, { json: false })).toBe(`[afk] boot: the park sweep failed\n${e.stack}`);
  });

  it("puts info on stdout and warnings and errors on stderr, plain without the setting", () => {
    delete process.env.AFK_LOG_FORMAT;
    const w = written(() => {
      log.info("m", "one");
      log.warn("m", "two");
      log.error("m", "three", "a thrown string");
    });
    expect(w.out).toEqual(["[afk] m: one\n"]);
    expect(w.err).toEqual(["[afk] m: two\n", "[afk] m: three error=a thrown string\n"]);
  });

  it("carries the id of the request being served, and none outside one", () => {
    process.env.AFK_LOG_FORMAT = "json";
    const inside = written(() => withRequestNote({ id: "door-0123456789", statements: 0, bytes: null }, () => log.info("m", "inside")));
    const outside = written(() => log.info("m", "outside"));
    expect(JSON.parse(inside.out[0]).request).toBe("door-0123456789");
    expect(JSON.parse(outside.out[0])).not.toHaveProperty("request");
  });

  it("redacts a secret as it is written: by pattern before any rules are gathered, and by exact match after", () => {
    process.env.AFK_LOG_FORMAT = "json";
    delete g.__afkRedactionRules;
    const byPattern = written(() => log.error("m", `a key ${FAKE_AWS_KEY} in the message`, { header: `Bearer ${FAKE_AWS_KEY}`, error: new Error(`failed with ${FAKE_AWS_KEY}`) }));
    const text = byPattern.err.join("");
    expect(text).not.toContain(FAKE_AWS_KEY);
    expect(JSON.parse(text).message).toBe("a key [redacted: AWS access key …4567] in the message");

    const issued = "afk-issued-0f9e8d7c6b5a4f3e2d1c";
    g.__afkRedactionRules = { rules: makeRules([[issued, "afk token"]]), at: Date.now(), gathering: null };
    const exact = written(() => log.info("m", "a token", { token: issued, quoted: `"${issued}"` }));
    expect(exact.out.join("")).not.toContain(issued);
    expect(JSON.parse(exact.out[0]).token).toMatch(/^\[redacted: afk token/);
    delete process.env.AFK_LOG_FORMAT;
    expect(written(() => log.info("m", `plain ${FAKE_AWS_KEY}`)).out.join("")).not.toContain(FAKE_AWS_KEY);
  });


  it("routes what still calls console into the log with AFK_LOG_FORMAT=json, and leaves it alone without", () => {
    const kept = { ...console };
    const c = globalThis as typeof globalThis & { __afkConsoleRouted?: boolean };
    try {
      delete process.env.AFK_LOG_FORMAT;
      routeConsole();
      expect(console.warn).toBe(kept.warn);
      process.env.AFK_LOG_FORMAT = "json";
      routeConsole();
      const w = written(() => console.warn("next said %s", `hi ${FAKE_AWS_KEY}`));
      expect(JSON.parse(w.err[0])).toMatchObject({ level: "warn", module: "console", message: "next said hi [redacted: AWS access key …4567]" });
    } finally {
      Object.assign(console, kept);
      delete c.__afkConsoleRouted;
    }
  });

  it("writes a sweep's lines at error where they say something went wrong, and at info otherwise", () => {
    delete process.env.AFK_LOG_FORMAT;
    const said = log.said("vuln-monitor-sweep");
    const w = written(() => {
      said("vulnerability monitor: scanned Fixture, 0 new");
      said("vulnerability monitor on Fixture failed: the scan timed out");
    });
    expect(w.out).toEqual(["[afk] vuln-monitor-sweep: vulnerability monitor: scanned Fixture, 0 new\n"]);
    expect(w.err).toEqual(["[afk] vuln-monitor-sweep: vulnerability monitor on Fixture failed: the scan timed out\n"]);
  });

  it("redacts a JSON line's values before writing it, so the line still parses", () => {
    const rules = makeRules([['pa"ss\\word-0123456789', "afk token"]]);
    const line = formatLine("error", "m", 'a "quoted" pa"ss\\word-0123456789 here', { url: "postgres://u:pa\"ss\\word-0123456789@db/x" }, { json: true, now: NOW, rules });
    const parsed = JSON.parse(line);
    expect(line).not.toContain("word-0123456789");
    expect(parsed.message).toBe('a "quoted" [redacted: afk token …6789] here');
  });
});
