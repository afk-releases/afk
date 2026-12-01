import { describe, expect, it } from "vitest";
import { faultKey, normaliseMessage, topFrame } from "./browser-errors";

/** How one fault is told from another (AFK-2872). */
describe("faultKey", () => {
  const chrome = (id: string) => ({
    name: "TypeError",
    message: `Cannot read properties of undefined (reading 'title') on todo ${id}`,
    stack: [
      `TypeError: Cannot read properties of undefined (reading 'title') on todo ${id}`,
      "    at TodoPane (https://board.example/_next/static/chunks/app-3f2a.js:1:2345)",
      "    at renderWithHooks (https://board.example/_next/static/chunks/react-9c1.js:9:88)",
    ].join("\n"),
  });

  it("is one key for one fault naming ten different UUIDs", () => {
    const keys = new Set(Array.from({ length: 10 }, () => faultKey(chrome(crypto.randomUUID()))));
    expect(keys.size).toBe(1);
  });

  it("tells faults apart by name, top frame and message", () => {
    const a = chrome("x");
    expect(faultKey({ ...a, name: "RangeError" })).not.toBe(faultKey(a));
    expect(faultKey({ ...a, message: "something else" })).not.toBe(faultKey(a));
    expect(faultKey({ ...a, stack: a.stack.replace("TodoPane", "InboxPane") })).not.toBe(faultKey(a));
  });

  it("normalises URLs, UUIDs, quoted strings, hex runs and digits out of the message", () => {
    expect(
      normaliseMessage(
        `Failed to load https://board.example/api/todos/AFK-12?x=1 for 0b2f7c1e-1d2a-4c3b-9e8f-0123456789ab: "Ada's draft" at 0xdeadbeef1 and a1b2c3d4e5 after 342 ms`,
      ),
    ).toBe("Failed to load <url> for <uuid>: <str> at <hex> and <hex> after # ms");
  });

  it("takes the first frame with its origin off, Chrome's and Firefox's alike", () => {
    expect(topFrame("Error: x\n    at f (https://a.example:8443/_next/c.js:1:2)\n    at g (h.js:3:4)")).toBe(
      "at f (/_next/c.js:1:2)",
    );
    expect(topFrame("f@https://a.example/_next/c.js:1:2\ng@https://a.example/h.js:3:4")).toBe("f@/_next/c.js:1:2");
    expect(topFrame("Error: mail me@example.com")).toBe("");
    expect(topFrame("")).toBe("");
  });
});
