import { afterEach, describe, expect, it } from "vitest";
import { forgetScans, PASS_KEPT_MS, SCAN_BOUND_MS, secretsVerdict, verdictOf } from "./artefact-secrets";
import { GITLEAKS_FOUND_EXIT } from "./public-guard";
import type { CheckOutcome } from "./check-place/shared";

/**
 * gitleaks' verdict on an artefact's version before a send (AFK-14486): the
 * first press starts the scan and is told to ask again, a pass stands for
 * the same words, a finding names its place and never its value, and
 * anything else refuses once and scans again at the next press.
 */

const settled = () => new Promise((done) => setImmediate(done));
const passed = (): CheckOutcome => ({ state: "passed", output: "" }) as CheckOutcome;

afterEach(() => forgetScans());

describe("gitleaks over an artefact's version (AFK-14486)", () => {
  it("runs once while the press asks again, then passes", async () => {
    let runs = 0;
    const run = async () => (runs++, passed());
    expect(secretsVerdict("k", run)).toEqual({ state: "running" });
    expect(secretsVerdict("k", run)).toEqual({ state: "running" });
    await settled();
    expect(secretsVerdict("k", run)).toEqual({ state: "passed" });
    expect(runs).toBe(1);
  });

  it("names where a finding sits, from gitleaks' redacted output, and keeps refusing the same words", async () => {
    const output = "Finding:     REDACTED\nSecret:      REDACTED\nRuleID:      aws-access-token\nEntropy:     3.6\nFile:        body.md\nLine:        7\n";
    const found = { state: "failed", output, exitCode: GITLEAKS_FOUND_EXIT } as CheckOutcome;
    secretsVerdict("k", async () => found);
    await settled();
    expect(secretsVerdict("k", async () => passed())).toEqual({ state: "found", places: ["line 7 of the body"] });
    expect(secretsVerdict("k", async () => passed())).toEqual({ state: "found", places: ["line 7 of the body"] });
  });

  it("refuses a scan that stopped once, in its words, and scans again at the next press", async () => {
    let runs = 0;
    const stopped = async () => (runs++, { state: "failed", output: "", exitCode: 1 } as CheckOutcome);
    secretsVerdict("k", stopped);
    await settled();
    expect(secretsVerdict("k", stopped)).toMatchObject({ state: "stopped", words: expect.stringMatching(/^gitleaks /) });
    expect(secretsVerdict("k", stopped)).toEqual({ state: "running" });
    expect(runs).toBe(2);
  });

  it("refuses a scan that couldn't start, keeping nothing", () => {
    expect(secretsVerdict("k", () => ({ refused: "this artefact's product has no repo for gitleaks to read it under" }))).toEqual({
      state: "stopped",
      words: "this artefact's product has no repo for gitleaks to read it under",
    });
    expect(secretsVerdict("k", () => ({ refused: "again" }))).toEqual({ state: "stopped", words: "again" });
  });

  it("refuses a scan that outlives its bound, and reads a pass again past an hour", async () => {
    const now = Date.now();
    secretsVerdict("slow", () => new Promise<CheckOutcome>(() => {}), now);
    expect(secretsVerdict("slow", async () => passed(), now + SCAN_BOUND_MS + 1)).toMatchObject({ state: "stopped", words: expect.stringMatching(/no answer within 2 minutes/) });
    secretsVerdict("old", async () => passed(), now);
    await settled();
    expect(secretsVerdict("old", async () => passed(), Date.now() + 1)).toEqual({ state: "passed" });
    expect(secretsVerdict("old", async () => passed(), Date.now() + PASS_KEPT_MS + 1)).toEqual({ state: "running" });
  });

  it("reads no answer, and a network failure, as stopped", () => {
    expect(verdictOf(null)).toEqual({ state: "stopped", words: "gitleaks gave no answer" });
    expect(verdictOf({ state: "passed", output: "", network: "dial tcp: refused" } as CheckOutcome)).toMatchObject({ state: "stopped", words: expect.stringMatching(/network/) });
  });
});
