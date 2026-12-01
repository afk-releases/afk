import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { calledByCommand, COMMAND_HOLD_MS, currentCall, inCall, commandHold, commandHoldMs, noteStored, outsideCall, STORED_LINE, viaCommand } from "./call-via";
import { answerCommand, answerRpc, toolSet } from "./mcp-rpc";
import { isStoredResult } from "./stored-line";
import { defTool } from "./harness-tool";

/**
 * A call through `afk-tool` (AFK-7504): marked for its own work, so nothing
 * it does waits past a shell call, and its result leads with the stored line
 * where it stored something.
 */
describe("a call through afk-tool", () => {
  afterEach(() => {
    delete process.env.AFK_COMMAND_HOLD_MS;
  });

  const set = toolSet("harness", [
    defTool("ask", "Stores what it asks.", {}, async () => {
      // Read after an await, as a store hook reads it.
      await new Promise((r) => setTimeout(r, 1));
      noteStored();
      return JSON.stringify({ deferred: ["Keep it?"] });
    }),
    defTool("read", "Stores nothing.", { ref: z.string() }, async ({ ref }) => `read ${ref}`),
  ]);
  const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

  it("is marked for its own work only, an await included, and not for what it leaves running", async () => {
    expect(calledByCommand()).toBe(false);
    const seen = await viaCommand(async () => {
      await new Promise((r) => setTimeout(r, 1));
      return [calledByCommand(), outsideCall(() => calledByCommand())];
    });
    expect(seen).toEqual([true, false]);
    expect(calledByCommand()).toBe(false);
  });

  /* F1 of AFK-7504's Verify: AsyncLocalStorage follows every promise and
     timer a call makes, so work it leaves running must read unmarked. */
  it("reads work a call left running as unmarked once it has answered, and work it took outside the call as unmarked at once", async () => {
    const seen: Record<string, boolean[]> = { left: [], outside: [], back: [] };
    let release: () => void = () => {};
    const later = new Promise<void>((r) => (release = r));
    const leaves = toolSet("harness", [
      defTool("leave", "Leaves work running.", {}, async () => {
        void later.then(() => seen.left.push(calledByCommand()));
        const via = currentCall();
        void outsideCall(async () => {
          seen.outside.push(calledByCommand());
          // A step the call itself waits on is taken back into it.
          seen.back.push(inCall(via, () => calledByCommand()));
        });
        return "left";
      }),
    ]);
    await answerCommand(leaves, call("leave"));
    release();
    await later;
    await new Promise((r) => setTimeout(r, 1));
    expect(seen).toEqual({ left: [false], outside: [false], back: [true] });
  });

  it("leads a stored call's result with the stored line, and leaves any other result as the tool gave it", async () => {
    const stored = await answerCommand(set, call("ask"));
    expect(stored?.result).toEqual({ content: [{ type: "text", text: STORED_LINE }, { type: "text", text: '{"deferred":["Keep it?"]}' }] });
    expect(await answerCommand(set, call("read", { ref: "AFK-1" }))).toEqual(await answerRpc(set, call("read", { ref: "AFK-1" })));
    // The same tool called from the engine's own MCP client stores as it always did, with no line.
    expect((await answerRpc(set, call("ask")))?.result).toEqual({ content: [{ type: "text", text: '{"deferred":["Keep it?"]}' }] });
  });

  it("reads as stored in the transcript only where the line leads it", () => {
    expect(isStoredResult(`${STORED_LINE}\n{"deferred":[]}`)).toBe(true);
    expect(isStoredResult('{"deferred":[]}')).toBe(false);
    expect(isStoredResult(undefined)).toBe(false);
  });

  it("holds machine work and slots at most eight minutes, which AFK_COMMAND_HOLD_MS shortens, and leaves an unmarked call's bound alone", () => {
    expect(COMMAND_HOLD_MS).toBe(8 * 60_000);
    expect(commandHold(20 * 60_000)).toBe(20 * 60_000);
    expect(viaCommand(() => commandHold(20 * 60_000))).toBe(COMMAND_HOLD_MS);
    expect(viaCommand(() => commandHold(60_000))).toBe(60_000);
    process.env.AFK_COMMAND_HOLD_MS = "250";
    expect(commandHoldMs()).toBe(250);
    expect(viaCommand(() => commandHold(20 * 60_000))).toBe(250);
    process.env.AFK_COMMAND_HOLD_MS = "soon";
    expect(commandHoldMs()).toBe(COMMAND_HOLD_MS);
  });
});
