import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_FILES } from "./tree";
import { VENDORED_WHEELS, WHEELS_DIR } from "./wheels";

/** lizard's supply chain (AFK-10364; Security standard, Supply chain): each vendored wheel is PyPI's, and was three days old when it came. */

const DAY_MS = 86_400_000;

describe("the vendored wheels", () => {
  it("are each the file PyPI published, by its SHA-256", () => {
    for (const w of VENDORED_WHEELS) {
      const sha = createHash("sha256").update(readFileSync(path.join(WHEELS_DIR, w.file))).digest("hex");
      expect(sha, w.file).toBe(w.sha256);
    }
  });

  it("were each uploaded at least three days before they were added, as pnpm's minimumReleaseAge holds a package", () => {
    for (const w of VENDORED_WHEELS) expect(Date.parse(w.added) - Date.parse(w.uploaded), w.file).toBeGreaterThanOrEqual(3 * DAY_MS);
  });

  it("are the only files in their directory, the wheels the pod is given, and the ones the script reads", () => {
    expect(readdirSync(WHEELS_DIR).sort()).toEqual(VENDORED_WHEELS.map((w) => w.file).sort());
    expect(TOOL_FILES.slice(1)).toEqual(VENDORED_WHEELS.map((w) => `${WHEELS_DIR}/${w.file}`));
    const script = readFileSync(TOOL_FILES[0], "utf8");
    expect(script).toContain(`WHEELS = (${VENDORED_WHEELS.map((w) => `"${w.file}"`).join(", ")})`);
    for (const w of VENDORED_WHEELS) expect(w.file.startsWith(`${w.project}-${w.version}-`), w.file).toBe(true);
  });
});
