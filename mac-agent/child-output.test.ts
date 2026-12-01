import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHILD_OUTPUT_BYTES, childOutputBytes } from "../src/lib/child-output.ts";
import { PASTEBOARD_MAX, pasteboardFailure } from "./helper.mts";

// The Mac agent's processes each work out how much output one child may hand
// back as the hub's server does (AFK-8990), in their own files, since each
// runs on its own: each copy's formula is run here on the hub's inputs.
const HEAPS = [560 * 2 ** 20, 2348810240, 4288 * 2 ** 20, 64 * 2 ** 30];
const COPIES: [string, () => Promise<{ childOutputBytes: (heap: number) => number; overrunOf: (err: unknown) => string }>][] = [
  ["agent.mts", () => import("./agent.mts")],
  ["lease-run.mts", () => import("./lease-run.mts")],
  ["vm-runner.mts", () => import("./vm-runner.mts")],
];

describe("the Mac agent's child output bounds (AFK-8990)", () => {
  for (const [file, load] of COPIES) {
    it(`${file} works its bound out as the hub does, and every maxBuffer in it takes it`, async () => {
      expect(HEAPS.map((await load()).childOutputBytes)).toEqual(HEAPS.map(childOutputBytes));
      const bounds = [...readFileSync(path.join(import.meta.dirname, file), "utf8").matchAll(/maxBuffer: ([^,}\s]+)/g)].map((m) => m[1]);
      expect(bounds.length).toBeGreaterThan(0);
      expect(bounds.filter((b) => b !== "CHILD_OUTPUT_BYTES")).toEqual([]);
    });
  }

  // Each copy runs in this process, on this process's heap, so its bound is the hub's here.
  for (const [file, load] of COPIES) {
    it(`${file} puts an overrun's words ahead of a child's error, and none ahead of any other`, async () => {
      const { overrunOf } = await load();
      expect(overrunOf(Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))).toBe(`its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: `);
      expect(overrunOf(Object.assign(new Error("Command failed"), { code: 3 }))).toBe("");
      expect(overrunOf(null)).toBe("");
    });
  }

  it("reads the helper's pasteboard overrun as a pasteboard past PASTEBOARD_MAX, and any other failure as failureOf does", () => {
    const overrun = Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    expect(pasteboardFailure("simctl pbpaste", overrun, "")).toBe(`the device's pasteboard holds more than ${PASTEBOARD_MAX} characters`);
    expect(pasteboardFailure("simctl pbpaste", Object.assign(new Error("Command failed"), { code: 1 }), "no device")).toBe("simctl pbpaste: no device");
  });
});
