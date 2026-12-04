import { execFile } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * e2e/serve.sh's build and seed under `wait`, and its readings of a replay's
 * copy (e2e/copy-watch.sh, AFK-4890), run against a tree of its own whose
 * `npx` is a stub, so no build runs.
 */
const root = path.resolve(__dirname, "../..");

function tree(npx: string, node?: string): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-e2e-serve-"));
  for (const f of ["e2e/serve.sh", "e2e/copy-watch.sh", "scripts/build-lock.sh", "images/hub/build-memory.mjs"]) {
    mkdirSync(path.join(d, path.dirname(f)), { recursive: true });
    copyFileSync(path.join(root, f), path.join(d, f));
  }
  mkdirSync(path.join(d, "public"));
  mkdirSync(path.join(d, "bin"));
  writeFileSync(path.join(d, "bin", "npx"), `#!/bin/sh\n${npx}\n`, { mode: 0o755 });
  // The seed and the server run under node itself (AFK-4889), so a test stands in for them there. The
  // build's memory wrapper (AFK-5268) runs on the real node, and runs the stub `npx`.
  if (node) writeFileSync(path.join(d, "bin", "node"), `#!/bin/sh\ncase "$1" in images/hub/build-memory.mjs) exec "${process.execPath}" "$@" ;; esac\n${node}\n`, { mode: 0o755 });
  mkdirSync(path.join(d, "home"));
  return d;
}

function serve(d: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      "sh",
      [path.join(d, "e2e/serve.sh"), "1"],
      { cwd: d, timeout: 30_000, env: { NODE_ENV: "test", PATH: `${d}/bin:${process.env.PATH}`, HOME: d, E2E_HOME: path.join(d, "home"), AFK_BUILD_LOCK: path.join(d, "lock"), ...env } },
      (e, stdout, stderr) => resolve({ code: e ? ((e as { code?: number }).code ?? null) : 0, out: stdout + stderr, ms: Date.now() - started }),
    );
  });
}

const gone = (f: string) => {
  try {
    lstatSync(f);
    return false;
  } catch {
    return true;
  }
};

describe("e2e/serve.sh", () => {
  it("exits as a failed build does, and lets go of the build lock", async () => {
    const d = tree(`[ "$1" = next ] && exit 3; exit 0`);
    const r = await serve(d);
    expect(r.code).toBe(3);
    expect(gone(path.join(d, "lock"))).toBe(true);
  });

  it("exits as a failed seed does, once the build passed", async () => {
    const d = tree(`[ "$1" = next ] && mkdir -p .next/standalone/.next .next/static; exit 0`, `case "$*" in *seed.mts*) exit 4 ;; esac; exit 0`);
    const r = await serve(d);
    expect(r.code).toBe(4);
    expect(gone(path.join(d, "lock"))).toBe(true);
  });

  it("has the build write its memory peak line under E2E_HOME, for e2e/build-peak.ts (AFK-13041)", async () => {
    const d = tree(`[ "$1" = next ] && mkdir -p .next/standalone/.next .next/static; exit 0`, `case "$*" in *seed.mts*) exit 4 ;; esac; exit 0`);
    const r = await serve(d);
    expect(r.code).toBe(4);
    const line = r.out.split("\n").find((l) => l.startsWith("afk build memory peak: "));
    expect(line).toBeDefined();
    expect(readFileSync(path.join(d, "home", "build-memory-peak"), "utf8")).toBe(`${line}\n`);
  });

  it("reads a copy that doesn't answer, and past E2E_SERVE_WITHIN stops it and what it started, repeating its readings (AFK-4890)", async () => {
    // A build that never ends, with a process under it.
    const d = tree(`[ "$1" = next ] || exit 0; sleep 60 & echo $! > "$HOME/worker"; wait`);
    const r = await serve(d, { E2E_SERVE_WITHIN: "2", E2E_READ_EVERY_S: "1" });
    expect(r.code).not.toBe(0);
    expect(r.ms).toBeLessThan(15_000);
    expect(r.out).toMatch(/e2e: at \ds, build; cpu used /);
    expect(r.out).toContain("probe: nothing listens on 1");
    expect(r.out).toMatch(/biggest: \S+ \d+M/);
    expect(r.out).toContain("e2e: not answering after 2s, so the copy stops. Its readings:");
    expect(gone(path.join(d, "lock"))).toBe(true);
    const worker = Number(readFileSync(path.join(d, "worker"), "utf8"));
    await new Promise((res) => setTimeout(res, 500));
    expect(existsSync(`/proc/${worker}`) && !readFileSync(`/proc/${worker}/stat`, "utf8").includes(") Z ")).toBe(false);
  });

  it("reads nothing where E2E_SERVE_WITHIN is unset, as the lander's e2e check runs it", async () => {
    const d = tree(`[ "$1" = next ] && exit 3; exit 0`);
    const r = await serve(d, { E2E_READ_EVERY_S: "1" });
    expect(r.out).not.toContain("e2e: at ");
    expect(existsSync(path.join(d, "home", "step"))).toBe(false);
  });
});
