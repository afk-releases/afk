import { afterEach, describe, expect, it, vi } from "vitest";
import { UPLOADS_META } from "./upload-protocol";

/**
 * A put_in_copy call's values are held in memory for the call (AFK-7610,
 * Verification standard 2.15). The runner's link materialises the call and
 * the harness tool takes the value, and each bundle that loads `uploads.ts`
 * has a copy of its own: loading it twice under `vi.resetModules` makes two,
 * and a value one holds the other takes. Its own file, because it resets the
 * module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("put_in_copy's held values, across bundles", () => {
  it("are one store, whichever copy holds and whichever takes", async () => {
    vi.resetModules();
    const link = await import("./uploads");
    vi.resetModules();
    const tool = await import("./uploads");
    expect(tool.takeHeld).not.toBe(link.takeHeld);
    const { message, done } = await link.materialise("s-two", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "put_in_copy", arguments: { values: [{ key: "a", file: "/pod/v" }] }, _meta: { [UPLOADS_META]: [{ at: "/pod/v", kind: "file", files: [{ rel: "", data: Buffer.from("value").toString("base64") }] }] } },
    });
    const at = (message as { params: { arguments: { values: { file: string }[] } } }).params.arguments.values[0].file;
    expect(tool.takeHeld("s-two", at)?.toString()).toBe("value");
    await done();
    expect(tool.takeHeld("s-two", at)).toBeNull();
  });
});
