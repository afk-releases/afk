import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { bareRepoPath, httpBackend, prepareBare, Slots } from "./git-remote";
import { cwdStub, onPath, tmpdirSeen } from "./child-cwd.fixture";

/** git's children of git-remote.ts start outside afk's checkout (AFK-12661). */

const scratch = mkdtempSync(path.join(tmpdir(), "afk-git-remote-cwd-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

const realGit = onPath("git");
const git = (...args: string[]) => execFileSync(realGit, args, { cwd: tmpdir(), encoding: "utf8" });

describe("git started outside afk's checkout (AFK-12661)", () => {
  it("inits a new bare repo from inside it", async () => {
    const stub = cwdStub("git", `exec '${realGit}' "$@"`);
    const bare = path.join(scratch, "git", "p", "started.git");
    vi.stubEnv("PATH", stub.path);
    await prepareBare(bare, path.join(scratch, "no-checkout"));
    expect(existsSync(path.join(bare, "HEAD"))).toBe(true);
    expect(stub.started().length).toBeGreaterThan(0);
    expect(stub.started()).not.toContain(process.cwd());
    expect(stub.started()[0]).toBe(realpathSync(bare));
  });

  it("serves http-backend from the system's temporary directory, and a ref listing still reads the refs", async () => {
    const checkout = path.join(scratch, "checkout");
    git("init", "-q", "-b", "main", checkout);
    writeFileSync(path.join(checkout, "f"), "f\n");
    git("-C", checkout, "add", ".");
    git("-C", checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "one");
    const served = bareRepoPath("p", "started-served");
    rmSync(served, { recursive: true, force: true });
    git("clone", "-q", "--bare", checkout, served);
    const stub = cwdStub("git", `exec '${realGit}' "$@"`);
    vi.stubEnv("PATH", stub.path);
    const refs = await httpBackend(new Request("http://afk/git/p/started-served.git/info/refs?service=git-upload-pack"), "/p/started-served.git/info/refs", null, new Slots(1));
    expect(refs.status).toBe(200);
    expect(await refs.text()).toContain("refs/heads/main");
    expect(stub.started()).toEqual([tmpdirSeen()]);
  });
});
