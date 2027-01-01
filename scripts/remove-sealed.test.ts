import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeSealed } from "./remove-sealed";

const SEALED = ["runs/claude-eval-a", "runs/claude-eval-a/sealed", "runs/claude-eval-a/sealed/home"];

describe("removing what the eval CLI kept (AFK-15357)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "remove-sealed-"));
  });
  // Opened top down first: a case that failed leaves directories rmSync can't enter.
  afterEach(() => {
    for (const dir of ["outside", ...SEALED]) if (existsSync(path.join(root, dir))) chmodSync(path.join(root, dir), 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  it("removes a read-only run directory with its sealed one, and leaves what a link in it points to", () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "kept"), "");
    chmodSync(outside, 0o500);

    const runs = path.join(root, "runs");
    const [run, sealed, home] = SEALED.map((dir) => path.join(root, dir));
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, "note"), "");
    symlinkSync(outside, path.join(home, "link"));
    chmodSync(home, 0o500);
    chmodSync(sealed, 0o000);
    chmodSync(run, 0o500);

    expect(removeSealed(runs)).toBeNull();
    expect(existsSync(runs)).toBe(false);
    expect(existsSync(path.join(outside, "kept"))).toBe(true);
    expect(statSync(outside).mode & 0o777).toBe(0o500);
  });

  it("says why it couldn't, and never throws", () => {
    expect(removeSealed(path.join(root, "gone"))).toContain("ENOENT");
  });
});
