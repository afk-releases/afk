import { execFile } from "node:child_process";
import { constants } from "node:buffer";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { CHILD_OUTPUT_BYTES, PARSED_YAML_BYTES, YAML_HEAP_PER_BYTE, childOutputBytes, isOverrun, namedOverrun, parsedYamlBytes, rethrowNamed } from "./child-output";
import { parseChecks } from "./checks";

const exec = promisify(execFile);
const OVERRUN = Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
const ROOT = path.resolve(__dirname, "../..");

describe("one child's output, bounded by the heap of the process that runs it (AFK-8990)", () => {
  it("is a twelfth of the heap's limit", () => {
    expect(childOutputBytes(2348810240)).toBe(195734186);
    expect(childOutputBytes(560 * 2 ** 20)).toBe(Math.floor((560 * 2 ** 20) / 12));
  });

  it("never passes the longest string V8 makes, however large the heap", () => {
    expect(childOutputBytes(64 * 2 ** 30)).toBe(constants.MAX_STRING_LENGTH);
  });

  it("is this process's own", async () => {
    const { getHeapStatistics } = await import("node:v8");
    expect(CHILD_OUTPUT_BYTES).toBe(childOutputBytes(getHeapStatistics().heap_size_limit));
  });
});

describe("the largest YAML text the server parses (AFK-8990)", () => {
  it("is what a parse at its measured heap per byte fits in a quarter of the heap", () => {
    expect(parsedYamlBytes(2348810240)).toBe(Math.floor(2348810240 / 4 / YAML_HEAP_PER_BYTE));
    expect(PARSED_YAML_BYTES).toBeGreaterThan(51_763 * 10);
  });

  it("refuses a checks file past it before parsing, saying so", () => {
    expect(() => parseChecks(`# ${"x".repeat(PARSED_YAML_BYTES)}\n`)).toThrow(/^\.afk\/checks\.yaml is \d+ MiB, past the \d+ MiB of YAML this server parses/);
  });
});

describe("an overrun's error (AFK-8990)", () => {
  // One write past the bound, then a wait that writes nothing, so the child is stopped for its output alone.
  const loud = ["-c", "echo said >&2; printf 'y\\ny\\ny\\ny\\ny\\ny\\n'; exec sleep 5"];

  it("says which command's output passed how much, in its message and its stderr", async () => {
    const err = await exec("sh", loud, { maxBuffer: 10, cwd: tmpdir() }).catch((e) => namedOverrun(e, 10)) as { message: string; stderr: string };
    expect(err.message).toBe("sh -c: its stdout passed the 10 bytes one child's output may take here (child-output.ts)");
    expect(err.stderr.split("\n")[0]).toBe(err.message);
  });

  it("names the bound in MiB, as a call's catch rethrows it", async () => {
    // At the real bound the child would have to print hundreds of MiB, so only the words are read at it.
    const fake = Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", cmd: "/usr/bin/git log --all", stderr: "" });
    expect(() => rethrowNamed(fake)).toThrow(`git log: its stdout passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here`);
  });

  it("puts its words ahead of a stderr read as bytes", () => {
    const fake = { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: "stdout maxBuffer length exceeded", cmd: "git archive", stderr: Buffer.from("warned") };
    expect(String(namedOverrun(fake, 2 ** 20).stderr)).toBe("git archive: its stdout passed the 1 MiB one child's output may take here (child-output.ts)\nwarned");
  });

  it("leaves any other failure as it was", async () => {
    const err = (await exec("sh", ["-c", "echo no >&2; exit 3"], { cwd: tmpdir() }).catch((e) => namedOverrun(e))) as { message: string; stderr: string; code: number };
    expect(isOverrun(err)).toBe(false);
    expect(err.code).toBe(3);
    expect(err.stderr).toBe("no\n");
    expect(err.message).toMatch(/^Command failed: sh -c/);
    expect(namedOverrun(null)).toBeNull();
  });
});

describe("a delivery's command that overran (AFK-8990)", () => {
  it("says so ahead of what the command printed before it was stopped", async () => {
    const { ranOf } = await import("./delivery/exec");
    const ran = ranOf(Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", cmd: "kubectl get pods -A" }), "NAME READY\n", "");
    expect(ran).toEqual({ ok: false, code: null, out: `kubectl get: its stdout passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here (child-output.ts)\nNAME READY`, stdout: "NAME READY\n" });
  });

  it("reads any other end as before", async () => {
    const { ranOf } = await import("./delivery/exec");
    expect(ranOf(Object.assign(new Error("Command failed"), { code: 1 }), "diff\n", "warned")).toEqual({ ok: false, code: 1, out: "diff\n\nwarned", stdout: "diff\n" });
    expect(ranOf(Object.assign(new Error("Command failed: x"), { code: 2 }), "", "")).toEqual({ ok: false, code: 2, out: "Command failed: x", stdout: "" });
    expect(ranOf(null, "ok\n", "")).toEqual({ ok: true, code: 0, out: "ok", stdout: "ok\n" });
  });
});

describe("the copies in processes that can't import it (AFK-8990)", () => {
  // The hub's inputs: a 1 GiB cell agent's 560 MiB heap, Dev Squad's hub's 2.19 GiB, a Mac's 4,288 MiB, and one past the string limit.
  // The Mac agent's copies run in the Mac suite (mac-agent/child-output.test.ts), since this one reads nothing under mac-agent/.
  const HEAPS = [560 * 2 ** 20, 2348810240, 4288 * 2 ** 20, 64 * 2 ** 30];
  const COPIES: [string, () => Promise<{ childOutputBytes: (heap: number) => number; overrunOf?: (err: unknown) => string }>][] = [
    ["cell-agent/agent.mts", () => import("../../cell-agent/agent.mts")],
    ["images/builder/build.mts", () => import("../../images/builder/build.mts")],
    ["clip-core.ts, which runs flat in runners, kits and Macs", () => import("./clip-core")],
    ["the pass's reach.mjs", () => import("../../plugin/afk/skills/improve-codebase-architecture/reach.mjs")],
  ];
  for (const [name, load] of COPIES) {
    it(`${name} works its bound out as this file does`, async () => {
      const copy = await load();
      expect(HEAPS.map(copy.childOutputBytes)).toEqual(HEAPS.map(childOutputBytes));
    });
  }

  // Each copy runs in this process, on this process's heap, so its bound is this file's.
  for (const [name, load] of COPIES.slice(0, 3)) {
    it(`${name} puts an overrun's words ahead of a child's error, and none ahead of any other`, async () => {
      const { overrunOf } = await load();
      expect(overrunOf!(OVERRUN)).toBe(`its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: `);
      expect(overrunOf!(Object.assign(new Error("Command failed"), { code: 3 }))).toBe("");
      expect(overrunOf!(null)).toBe("");
    });
  }

  it("reach.mjs names execFileSync's ENOBUFS as its git log's output passing the bound, and passes any other error on", async () => {
    const { gitLogFailure } = (await import("../../plugin/afk/skills/improve-codebase-architecture/reach.mjs")) as { gitLogFailure: (e: unknown, since: string) => Error };
    const enobufs = Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" });
    expect(gitLogFailure(enobufs, "abc1234").message).toBe(`git log: its output since abc1234 passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: read from a later commit`);
    const other = new Error("fatal: bad revision");
    expect(gitLogFailure(other, "abc1234")).toBe(other);
  });

  it("leaves no maxBuffer in the cell agent but its own", () => {
    const text = readFileSync(path.join(ROOT, "cell-agent/agent.mts"), "utf8");
    const bounds = [...text.matchAll(/maxBuffer: ([^,}\s]+)/g)].map((m) => m[1]);
    expect(bounds.length).toBeGreaterThan(0);
    expect(bounds.filter((b) => b !== "CHILD_OUTPUT_BYTES")).toEqual([]);
  });
});
