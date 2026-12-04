import { describe, expect, it } from "vitest";
import { afkFaultOf, bareException, LAST_WORD_CHARS, lastWord, notBackLine } from "./journey-faults";
import { failureCause, recordingFailedLine } from "./todo-accepts";

describe("which failed recordings of main are afk's own (AFK-5912)", () => {
  it("is the recorder's exception, a clone afk couldn't make, afk's kit failing to load, and a run lost where it ran", () => {
    expect(afkFaultOf("afk's recorder failed: EXDEV: cross-device link not permitted")).toBe("exception");
    expect(afkFaultOf("afk couldn't clone app to record it")).toBe("clone");
    expect(afkFaultOf("its recording didn't come back from where it ran (it failed):\n[afk] setup:\nError: Cannot find module '/afk-kit/preload.cjs'")).toBe("kit");
    for (const state of ["error", "interrupted", "passed"]) expect(afkFaultOf(`its recording didn't come back from where it ran (it ${state}): lost to the line`)).toBe("lost");
    expect(afkFaultOf("its run came back from its cell without what it read (it passed):\n…")).toBe("lost");
    expect(afkFaultOf("its terminal's output didn't come back from its cell: an afk-cell before AFK-3699 gives its pod no pty")).toBe("lost");
  });

  it("is never the product's own: its test failing or timing out, its setup or a need failing, or its declarations", () => {
    for (const error of [
      "expect(locator).toBeVisible() failed",
      "its recording didn't come back from where it ran (it failed):\n[afk] setup:\nERR_PNPM_OUTDATED_LOCKFILE",
      "its recording didn't come back from where it ran (it timed out):\n…",
      "its slow run never ran the test a guest pays (it skipped):\n…",
      "main's .afk/journeys.yaml at aaaaaaaaaaaa doesn't declare AFK-1",
      null,
    ]) expect(afkFaultOf(error)).toBeNull();
  });

  it("cuts every path, quoted string and name of the product's from an exception's words", () => {
    expect(bareException("afk's recorder failed: EXDEV: cross-device link not permitted, rename '/data/afk/lander/shop/x.mp4' -> '/data/afk/clips/y.mp4'", ["shop"])).toBe(
      "EXDEV: cross-device link not permitted, rename … -> …",
    );
    expect(bareException("afk's recorder failed: ENOENT: no such file, open /data/afk/lander/shop/a for shop's app", ["shop", "app"])).toBe("ENOENT: no such file, open … for …'s …");
  });
});

describe("a failed run's last word, with the log it introduces (AFK-12358)", () => {
  // The two forms the cell agent's serviceFailure writes, each ending in the ended instance's log.
  const exited = "service web exited with code 255 (Error); the last lines the instance that ended logged:";
  const probe = "service web never passed its health check: its startup probe failed 3 times, last saying: connection refused, so the kubelet stopped it with code 137 (Error) and started it again; the last lines the instance that ended logged:";
  const run = (head: string, log: string) => `[afk] check-web: Dockerfile at fixture 5d1121e8426c, built in the cell\n[afk] the check's services never came up in the cell:\n[afk] ${head}\n${log}\n`;

  it("carries an exit's log after its colon, on the todo's line and the place's first line alike", () => {
    const output = run(exited, "exec /usr/local/bin/entrypoint.sh: exec format error");
    expect(lastWord(output)).toBe(`${exited} exec /usr/local/bin/entrypoint.sh: exec format error`);
    const first = notBackLine("error", output);
    expect(first).toBe(`its recording didn't come back from where it ran (it error): ${exited} exec /usr/local/bin/entrypoint.sh: exec format error:`);
    expect(recordingFailedLine("AFK-1", { sha: "abcdef0123", failedStep: null, error: `${first}\n${output}` })).toBe(`AFK-1's recording at abcdef0 failed: ${exited} exec /usr/local/bin/entrypoint.sh: exec format error`);
  });

  it("carries a health check's log, its lines joined, and keeps the newest past the bound", () => {
    expect(failureCause(run(probe, "listening on 3000\nready"))).toBe(`${probe} listening on 3000 · ready`);
    const long = Array.from({ length: 80 }, (_, i) => `line ${i} of the server's boot`).join("\n") + "\nError: config missing";
    const said = failureCause(run(probe, long));
    expect(said.length).toBe(LAST_WORD_CHARS);
    expect(said.startsWith(`${probe} …`)).toBe(true);
    expect(said.endsWith("line 79 of the server's boot · Error: config missing")).toBe(true);
  });

  it("cuts a head that alone passes the bound at the bound", () => {
    const head = `service web never passed its health check: ${"x".repeat(700)}; the last lines the instance that ended logged:`;
    expect(failureCause(run(head, "ready"))).toBe(head.slice(0, LAST_WORD_CHARS));
  });

  it("keeps today's reading of a last line with no closing colon, and one-line ends that say nothing was logged or read", () => {
    expect(failureCause("its recording didn't come back from where it ran (it interrupted): lost to the line\n[afk] app's pod")).toBe("app's pod");
    expect(failureCause(`[afk] ${"y".repeat(400)}\nafter`)).toBe("y".repeat(300));
    expect(failureCause("[afk] service web exited with code 1 (Error); the instance that ended logged nothing")).toBe("service web exited with code 1 (Error); the instance that ended logged nothing");
    expect(failureCause("[afk] service web exited with code 1 (Error); the log of the instance that ended couldn't be read: pods \"x\" not found")).toBe('service web exited with code 1 (Error); the log of the instance that ended couldn\'t be read: pods "x" not found');
    expect(failureCause("expect(locator).toBeVisible() failed\nmore")).toBe("expect(locator).toBeVisible() failed");
    expect(notBackLine("interrupted", "no word of afk's")).toBe("its recording didn't come back from where it ran (it interrupted):");
    expect(notBackLine("failed", "[afk] setup:")).toBe("its recording didn't come back from where it ran (it failed): setup:");
  });
});
