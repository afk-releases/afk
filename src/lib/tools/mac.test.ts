import { describe, expect, it } from "vitest";
import { z } from "zod";
import { macTools } from "./mac";

/**
 * How mac_test tells a session to name a port it reaches (AFK-896): the Mac
 * tells the job where it listens as `SESSION_HOST`, which is the host's side
 * of the bridge for a job in a VM, whose own 127.0.0.1 never reaches the
 * session's server (AFK-5277).
 */
describe("mac_test", () => {
  const tool = macTools("product", "session").find((t) => t.name === "mac_test")!;
  const reach = (tool.schema.reach as z.ZodType).description ?? "";

  it.each([
    ["its description", tool.description],
    ["its reach parameter", reach],
  ])("names a reached port by SESSION_HOST in %s, never 127.0.0.1", (_, words) => {
    expect(words).toContain("http://${SESSION_HOST}:${SESSION_PORT_");
    expect(words).not.toContain("127.0.0.1:${SESSION_PORT");
    expect(words).not.toContain("with host 127.0.0.1");
    expect(words).not.toContain("on the Mac's loopback, so");
  });
});

/** How mac_job sends a session to a build's whole log, which the job's row keeps only the tail of (AFK-8995). */
describe("mac_job", () => {
  const tool = macTools("product", "session").find((t) => t.name === "mac_job")!;

  it("names where a build's or test's whole log is, and how to fetch it", () => {
    expect(tool.description).toContain("`wholeLog` is where to fetch it");
    expect(tool.description).toContain("node mac.mjs fetch <job> log <dir>");
  });
});
