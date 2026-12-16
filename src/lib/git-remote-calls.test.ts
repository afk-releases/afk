import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Every fs call git-remote.ts and push-hook.ts make goes through these spies,
// which pass each call on, so a test counts the writes and readdirs of a call.
// Both make them through node:fs/promises (AFK-14252).
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const spied = { ...real };
  for (const name of ["readdir", "writeFile", "appendFile", "rename", "open"] as const) {
    (spied as Record<string, unknown>)[name] = vi.fn(real[name] as (...a: unknown[]) => unknown);
  }
  return { ...spied, default: spied };
});

const { keptPackCount, PACKS_KEPT_MS, prepareBare } = await import("./git-remote");

const scratch = fs.mkdtempSync(path.join(tmpdir(), "afk-git-remote-calls-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8" }).trim();
const count = (name: "readdir" | "writeFile" | "appendFile" | "rename" | "open") => vi.mocked(fsp[name]).mock.calls.length;
const writes = () => count("writeFile") + count("appendFile") + count("rename") + count("open");
const settle = () => new Promise((r) => setTimeout(r, 20));

function mirrored(name: string): { bare: string; checkout: string } {
  const checkout = path.join(scratch, name);
  execFileSync("git", ["init", "-q", "-b", "main", checkout], { cwd: scratch });
  git(checkout, "commit", "-q", "--allow-empty", "-m", "one");
  return { bare: path.join(scratch, "git", "p", `${name}.git`), checkout };
}

describe("prepareBare on a mirrored bare (AFK-6447)", () => {
  it("writes nothing and reads the pack directory at most once in 100 calls", async () => {
    const { bare, checkout } = mirrored("quiet");
    await prepareBare(bare, checkout);
    await settle();
    vi.clearAllMocks();
    for (let i = 0; i < 100; i++) await prepareBare(bare, checkout);
    await settle();
    expect(writes()).toBe(0);
    expect(count("readdir")).toBeLessThanOrEqual(1);
  });

  it("reads the pack directory again once a pack lands in it, or once a minute has passed", async () => {
    const { bare, checkout } = mirrored("packs");
    await prepareBare(bare, checkout);
    const before = await keptPackCount(bare);
    vi.clearAllMocks();
    expect(await keptPackCount(bare)).toBe(before);
    expect(count("readdir")).toBe(0);

    // A new commit in the checkout: the next call fetches it, as a pack.
    git(checkout, "commit", "-q", "--allow-empty", "-m", "two");
    await new Promise((r) => setTimeout(r, 5));
    await prepareBare(bare, checkout);
    await settle();
    expect(count("readdir")).toBe(1);
    expect(await keptPackCount(bare)).toBe(before + 1);
    expect(count("readdir")).toBe(1);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + PACKS_KEPT_MS);
    expect(await keptPackCount(bare)).toBe(before + 1);
    expect(count("readdir")).toBe(2);
  });
});
