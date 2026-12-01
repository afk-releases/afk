import { describe, expect, it } from "vitest";
import { CLI_PROCESS_FIELD, cliProcessOf, markStopped, stoppedBy } from "./runner-protocol";

describe("a result its runner relays after a signal (AFK-9521)", () => {
  const cancelled = { type: "result", subtype: "error_during_execution", is_error: true, stop_reason: "cancelled" };

  it("is marked with the signal where the turn failed", () => {
    const marked = markStopped(cancelled, "SIGTERM");
    expect(marked).toEqual({ ...cancelled, afk_stopped: "SIGTERM" });
    expect(stoppedBy(marked)).toBe("SIGTERM");
  });

  it("is left alone before any signal, and where the turn ended by itself", () => {
    expect(markStopped(cancelled, null)).toBe(cancelled);
    const success = { type: "result", subtype: "success", is_error: false };
    expect(markStopped(success, "SIGTERM")).toBe(success);
    const assistant = { type: "assistant" };
    expect(markStopped(assistant, "SIGTERM")).toBe(assistant);
    expect(stoppedBy(cancelled)).toBeNull();
  });
});

/** AFK-9520: which CLI process said an `init`, socket first, then the runner's stamp. */
describe("cliProcessOf", () => {
  it("names the process by its socket where the init carries one", () => {
    expect(cliProcessOf({ messaging_socket_path: "/tmp/cc-socks/1.sock", [CLI_PROCESS_FIELD]: "spawn-1" })).toBe("/tmp/cc-socks/1.sock");
  });

  it("names it by the runner's stamp where the init carries no socket, as in a cell pod", () => {
    expect(cliProcessOf({ type: "system", subtype: "init", [CLI_PROCESS_FIELD]: "spawn-1" })).toBe("spawn-1");
    expect(cliProcessOf({ messaging_socket_path: "", [CLI_PROCESS_FIELD]: "spawn-1" })).toBe("spawn-1");
  });

  it("names none where a runner from before the stamp said it", () => {
    expect(cliProcessOf({ type: "system", subtype: "init" })).toBeNull();
    expect(cliProcessOf({ [CLI_PROCESS_FIELD]: 7 })).toBeNull();
  });
});
