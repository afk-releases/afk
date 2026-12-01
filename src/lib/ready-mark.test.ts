import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { clearReady, markReady } from "./ready-mark";

describe("the readiness mark (AFK-7701)", () => {
  const aFile = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ready-mark-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, "afk-ready");
  };

  it("writes the file the probe tests, and clears one a container left behind", () => {
    const file = aFile();
    writeFileSync(file, "left\n");
    clearReady(file);
    expect(existsSync(file)).toBe(false);
    clearReady(file);
    markReady(file);
    expect(existsSync(file)).toBe(true);
  });

  it("does nothing where no file is named", () => {
    expect(() => {
      markReady(null);
      clearReady(null);
    }).not.toThrow();
  });
});
