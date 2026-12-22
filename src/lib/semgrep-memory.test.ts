import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The security pass's Semgrep memory flag (AFK-8997): two thirds of the
 * memory the pod's cgroup has free as scan.sh starts, never a fixed figure
 * sized for one pod, past which Semgrep's findings are silently fewer.
 */

const SCANNERS = path.join(process.cwd(), "plugin/afk/skills/security-pass/scanners");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function cgroup(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cgroup-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), `${text}\n`);
  return dir;
}

const flag = (dir: string) => execFileSync("sh", ["-c", `. "$1/semgrep-memory.sh"; semgrep_memory "$2"`, "sh", SCANNERS, dir], { cwd: dir, encoding: "utf8" }).trim();

const GIB = 2 ** 30;
const bytes = (gib: number) => String(Math.round(gib * GIB));

describe("Semgrep's memory in the security pass's scan.sh", () => {
  it("gives Semgrep two thirds of the pod's free memory, in MiB, however large the pod", () => {
    expect(flag(cgroup({ "memory.max": bytes(1.5), "memory.current": bytes(0.45) }))).toBe("--max-memory 716");
    expect(flag(cgroup({ "memory.max": bytes(10.9), "memory.current": bytes(1) }))).toBe(`--max-memory ${Math.floor(((Math.round(10.9 * GIB) - GIB) * 2) / 3 / 2 ** 20)}`);
  });

  it("sets no cap where the cgroup has no limit, none can be read, or none is left free", () => {
    expect(flag(cgroup({ "memory.max": "max", "memory.current": String(GIB) }))).toBe("");
    expect(flag(cgroup({}))).toBe("");
    expect(flag(cgroup({ "memory.max": String(GIB) }))).toBe("");
    expect(flag(cgroup({ "memory.max": String(GIB), "memory.current": String(GIB) }))).toBe("");
  });

  it("is what scan.sh hands Semgrep, with no fixed figure beside it", () => {
    const scan = readFileSync(path.join(SCANNERS, "scan.sh"), "utf8");
    expect(scan).toContain('. "$S/semgrep-memory.sh"');
    expect(scan).toContain("mem=$(semgrep_memory)");
    expect(scan).toMatch(/semgrep scan -j 1 \$mem /);
    expect(scan).not.toMatch(/--max-memory \d/);
  });
});
