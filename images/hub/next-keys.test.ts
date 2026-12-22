import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KEYED, zeroed, zeroKeys } from "./zero-keys.mjs";

/**
 * The keys `next build` makes, zeroed in the hub image (AFK-12416), and what
 * makes a zero key safe: afk uses neither draft mode nor Server Functions,
 * so nothing a published key would let anyone forge is ever read.
 */

const HEX = "9f".repeat(16);
const B64 = "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=";

/** A build's keyed files, as Next writes them. */
function built(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-next-keys-"));
  mkdirSync(path.join(dir, "server"));
  const preview = { previewModeId: HEX, previewModeSigningKey: HEX + HEX, previewModeEncryptionKey: HEX + HEX };
  writeFileSync(path.join(dir, "prerender-manifest.json"), JSON.stringify({ version: 4, routes: {}, preview }, null, 2));
  writeFileSync(path.join(dir, "server/preview-props.json"), JSON.stringify(preview));
  const manifest = { node: {}, edge: {}, encryptionKey: B64 };
  writeFileSync(path.join(dir, "server/server-reference-manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(dir, "server/server-reference-manifest.js"), `self.__RSC_SERVER_MANIFEST=${JSON.stringify(JSON.stringify(manifest))}`);
  return dir;
}

describe("the keys next build makes, zeroed in the hub image (AFK-12416)", () => {
  it("zeroes each key in every file, keeping its length and alphabet, as JSON and as JSON in a string", () => {
    const dir = built();
    zeroKeys(dir);
    const all = Object.keys(KEYED).map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n");
    expect(all).not.toContain(HEX.slice(0, 8));
    expect(all).not.toContain(B64.slice(0, 8));
    expect(JSON.parse(readFileSync(path.join(dir, "server/preview-props.json"), "utf8"))).toEqual({ previewModeId: "0".repeat(32), previewModeSigningKey: "0".repeat(64), previewModeEncryptionKey: "0".repeat(64) });
    expect(JSON.parse(readFileSync(path.join(dir, "server/server-reference-manifest.json"), "utf8")).encryptionKey).toBe(`${"A".repeat(43)}=`);
    expect(readFileSync(path.join(dir, "server/server-reference-manifest.js"), "utf8")).toContain(`\\"encryptionKey\\":\\"${"A".repeat(43)}=\\"`);
  });

  it("fails the build where a file names none of its keys, as a Next that moved them would", () => {
    const dir = built();
    writeFileSync(path.join(dir, "server/preview-props.json"), "{}");
    expect(() => zeroKeys(dir)).toThrow(/preview-props.json names none of previewModeId/);
    expect(zeroed('{"other":"x"}', ["encryptionKey"]).n).toBe(0);
  });

  it("finds neither draft mode nor a Server Function in afk's code, so a zero key guards nothing", () => {
    const grep = (pattern: string) => {
      try {
        // Run from src, not the repo root, each tree it greps named by its whole path.
        const root = path.join(import.meta.dirname, "../..");
        return execFileSync("git", ["grep", "-l", "-E", pattern, "--", ...["src", "runner", "e2e"].map((d) => path.join(root, d))], { cwd: path.join(root, "src"), encoding: "utf8" }).trim();
      } catch {
        // git grep exits 1 where nothing matches.
        return "";
      }
    };
    expect(grep(`^\\s*["']use server["']`)).toBe("");
    expect(grep(`\\bdraftMode\\(`)).toBe("");
  });
});
