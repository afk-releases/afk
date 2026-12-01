// @vitest-environment jsdom
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { PRELOAD_URL } from "./read-recorder.mts";

/**
 * In a jsdom file vite turns `new URL(…, import.meta.url)` into an http URL,
 * which node's loader refuses as a preload (AFK-11886), so every jsdom file
 * ran no test once the recorder was on. The recorder builds its preload's
 * URL from a path instead.
 */
it("hands its children a file URL to its preload in a jsdom file", () => {
  expect(PRELOAD_URL).toMatch(/^file:\/\//);
  expect(existsSync(fileURLToPath(PRELOAD_URL))).toBe(true);
});
