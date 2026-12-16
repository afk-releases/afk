import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { sdkDir } from "./runner-sdk";

/** A directory holding the SDK's entry, as a package does. */
function sdkAt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "sdk.mjs"), "export {};\n");
  return dir;
}

const unresolved = () => {
  throw new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'");
};

describe("sdkDir (AFK-14330)", () => {
  it("takes the SDK beside the runner's checkout first, then a release's hashed external", () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-runner-sdk-"));
    const external = sdkAt(path.join(root, ".next", "node_modules", "@anthropic-ai", "claude-agent-sdk-0a1b2c"));
    expect(sdkDir(root, unresolved).found).toBe(external);
    const beside = sdkAt(path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk"));
    expect(sdkDir(root, unresolved).found).toBe(beside);
    // Node's resolution is asked only where neither holds it.
    expect(sdkDir(root, () => pathToFileURL(sdkAt(path.join(root, "elsewhere")) + "/sdk.mjs").href).candidates).toHaveLength(2);
  });

  it("finds the SDK Node resolves where the standalone output's link to a linked kept copy dangles", () => {
    // A check pod's standalone build: its node_modules link points into a .pnpm directory tracing left out.
    const checkout = mkdtempSync(path.join(tmpdir(), "afk-runner-sdk-"));
    const root = path.join(checkout, ".next", "standalone");
    mkdirSync(path.join(root, "node_modules", "@anthropic-ai"), { recursive: true });
    symlinkSync("../.pnpm/claude-agent-sdk@1/node_modules/@anthropic-ai/claude-agent-sdk", path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk"));
    const kept = sdkAt(path.join(checkout, "keep", "node_modules", "@anthropic-ai", "claude-agent-sdk"));
    const resolve = () => pathToFileURL(path.join(kept, "sdk.mjs")).href;

    expect(sdkDir(root, unresolved)).toEqual({ found: null, candidates: [path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk")] });
    expect(sdkDir(root, resolve).found).toBe(kept);
  });
});
