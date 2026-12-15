import { BY_PLATFORM } from "../domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Pinned copies (AFK-1851): how a copy is named, so every cell takes it and
 * no Do's own environment is mistaken for one, and when its clock ends it.
 */
process.env.AFK_HOME ??= require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "afk-copies-"));

const db = { ...(await import("../store/bound/environments")), ...(await import("../store/bound/products")), ...(await import("../store/bound/sessions")), ...(await import("../store/bound/todo-writes")) };
const { ENVIRONMENT_NAME } = await import("../cells/names");
const { COPY_FAILED_MS, COPY_IDLE_MS, copyEnds, copyName, holderLive, isCopy, isCopyHolder, sweepCopies } = await import("./copies");
const { doEnvironmentName, sweepOwnEnvironments } = await import("./own");
const { TAKEN_DOWN } = await import("./stuck-sweep");

const SHA = "081d33c6a1b2c3d4e5f60718293a4b5c6d7e8f90";

async function product(environment: string) {
  const p = await db.createProduct(`copies ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), environment);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: repo.localPath, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  return (await db.getProduct(p.id))!;
}
const CLUSTER = "manifests: deploy/\n";

const iso = (ms: number) => new Date(ms).toISOString();

describe("a copy's name (AFK-1851)", () => {
  it("is do-copy-, its commit's seven and four hex, which every cell's agent takes", () => {
    const name = copyName(SHA, "3fa9");
    expect(name).toBe("do-copy-081d33c-3fa9");
    expect(new RegExp(ENVIRONMENT_NAME).test(name)).toBe(true);
    expect(isCopy(name)).toBe(true);
    expect(copyName(SHA)).toMatch(/^do-copy-081d33c-[0-9a-f]{4}$/);
  });

  it("refuses what isn't a commit or a nonce", () => {
    expect(() => copyName("main")).toThrow(/not a commit/);
    expect(() => copyName(SHA, "zz")).toThrow(/nonce/);
  });

  it("is never a Do's own environment, even on a product whose refs start COPY-", () => {
    for (const ref of ["COPY-1", "COPY-1234567", "AFK-1851", "ACME-12"]) expect(isCopy(doEnvironmentName(ref))).toBe(false);
    for (const env of ["integration", "demo", "do-copy-", "do-copy-081d33c", "do-copy-081d33c-3fa9-x", "do-copy-081D33C-3fa9"]) expect(isCopy(env)).toBe(false);
  });

  it("holders are a session or a part of afk", () => {
    expect(isCopyHolder("session:5e1c")).toBe(true);
    expect(isCopyHolder("part:replay")).toBe(true);
    expect(isCopyHolder("replay")).toBe(false);
    expect(isCopyHolder("part:a b")).toBe(false);
  });
});

describe("when a copy ends (AFK-1851)", () => {
  const now = new Date("2026-10-28T12:00:00Z");
  const fresh = { state: "deployed" as const, holder: "part:replay", touchedAt: iso(now.getTime() - 60_000), updatedAt: iso(now.getTime() - 120_000), namespace: "ns" };
  const facts = { now, holderLive: async () => true };

  it("keeps a copy in use whose holder lives", async () => {
    expect(await copyEnds(fresh, facts)).toBeNull();
  });

  it("ends one nothing has used for the idle window, but never mid-deploy", async () => {
    const idle = { ...fresh, touchedAt: iso(now.getTime() - COPY_IDLE_MS), updatedAt: iso(now.getTime() - COPY_IDLE_MS - 1) };
    expect(await copyEnds(idle, facts)).toMatch(/nothing has used it for 30 minutes/);
    expect(await copyEnds({ ...idle, state: "deploying" }, facts)).toBeNull();
  });

  it("ends a failed one within minutes of failing, not after the idle window, though its holder lives and read it since (AFK-6295)", async () => {
    const failed = { ...fresh, state: "failed" as const, touchedAt: iso(now.getTime()), updatedAt: iso(now.getTime() - COPY_FAILED_MS + 1) };
    expect(await copyEnds(failed, facts)).toBeNull();
    expect(await copyEnds({ ...failed, updatedAt: iso(now.getTime() - COPY_FAILED_MS) }, facts)).toMatch(/sat failed for 5 minutes/);
    expect(await copyEnds({ ...failed, state: "deployed", updatedAt: iso(now.getTime() - COPY_FAILED_MS) }, facts)).toBeNull();
    // One taken down as stuck holds no place, and keeps its row to the idle end so its holder hears why (AFK-4808).
    const stuck = { ...failed, updatedAt: iso(now.getTime() - COPY_FAILED_MS), output: `rolled out\n${TAKEN_DOWN}pod afk-hub-1 sat in ImagePullBackOff for 15 minutes` };
    expect(await copyEnds(stuck, facts)).toBeNull();
    expect(await copyEnds({ ...stuck, touchedAt: iso(now.getTime() - COPY_IDLE_MS), updatedAt: iso(now.getTime() - COPY_IDLE_MS) }, facts)).toMatch(/nothing has used it for 30 minutes/);
  });

  it("ends one whose holder has ended, deploying or not", async () => {
    expect(await copyEnds({ ...fresh, state: "deploying" }, { ...facts, holderLive: async () => false })).toMatch(/holder part:replay has ended/);
  });

  it("knows a holder by its session: a Do while its todo is on Activity, a part always", async () => {
    expect(await holderLive("part:recorder")).toBe(true);
    expect(await holderLive("session:no-such-session")).toBe(false);
    expect(await holderLive(null)).toBe(false);
    const p = await product(CLUSTER);
    const todo = await db.createTodo(p.id, "A Do with a copy", { creator: "human" });
    const s = await db.createSession("todo", todo.id, "Do", "do");
    expect(await holderLive(`session:${s.id}`)).toBe(false);
    await db.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    expect(await holderLive(`session:${s.id}`)).toBe(true);
    await db.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    expect(await holderLive(`session:${s.id}`)).toBe(false);
  });
});

describe("the sweeps over a copy (AFK-1851)", () => {
  it("the Do's own sweep leaves a copy alone, and still takes a stray do-<ref>", async () => {
    const p = await product(CLUSTER);
    const copy = await db.startEnvironmentDeploy(p.id, copyName(SHA, "0001"), { namespace: null, sha: SHA, requestedBy: "copy for part:replay" });
    await db.updateEnvironment(copy.id, { state: "deployed" });
    const stray = await db.startEnvironmentDeploy(p.id, "do-zz-999", { namespace: null, sha: SHA, requestedBy: "do ZZ-999" });
    await db.updateEnvironment(stray.id, { state: "deployed" });
    await sweepOwnEnvironments();
    const names = (await db.listEnvironments(p.id)).map((e) => e.name);
    expect(names).toContain(copyName(SHA, "0001"));
    expect(names).not.toContain("do-zz-999");
  });

  it("the copies' clock ends an idle copy and one whose holder ended, and keeps one in use", async () => {
    const p = await product(CLUSTER);
    const make = async (nonce: string, holder: string) => {
      const row = await db.startEnvironmentDeploy(p.id, copyName(SHA, nonce), { namespace: null, sha: SHA, requestedBy: `copy for ${holder}`, holder });
      await db.updateEnvironment(row.id, { state: "deployed" });
      return row.name;
    };
    const used = await make("000a", "part:replay");
    const gone = await make("000b", "session:no-such-session");
    await sweepCopies(new Date(Date.now() + 60_000));
    expect((await db.listEnvironments(p.id)).map((e) => e.name)).toEqual([used]);
    await sweepCopies(new Date(Date.now() + COPY_IDLE_MS + 60_000));
    expect(await db.listEnvironments(p.id)).toEqual([]);
    expect(gone).not.toBe(used);
  });

  it("keeps a following copy's branch and its first deploy's time through a redeploy that names neither (AFK-5508)", async () => {
    const p = await product(CLUSTER);
    const name = copyName(SHA, "00f1");
    const first = await db.startEnvironmentDeploy(p.id, name, { namespace: "ns", sha: SHA, requestedBy: "copy for session:s-1", holder: "session:s-1", follows: "s/AFK-5508/one" });
    expect(first.follows).toBe("s/AFK-5508/one");
    expect(first.createdAt).toBeTruthy();
    const again = await db.startEnvironmentDeploy(p.id, name, { namespace: "ns", sha: "1".repeat(40), requestedBy: "copy for session:s-1" });
    expect(again.follows).toBe("s/AFK-5508/one");
    expect(again.createdAt).toBe(first.createdAt);
    expect(again.sha).toBe("1".repeat(40));
    const pinned = await db.startEnvironmentDeploy(p.id, copyName(SHA, "00f2"), { namespace: "ns", sha: SHA, requestedBy: "copy for part:replay", holder: "part:replay" });
    expect(pinned.follows).toBeNull();
  });
});

describe("where a Do proves its branch (AFK-1860)", () => {
  it("reads the gate: a cluster copy takes the branch, nothing declared is a dev server", async () => {
    const { proofPlaceOf } = await import("./proof-place");
    expect(await proofPlaceOf(await product(CLUSTER))).toBe("branch-copy");
    const bare = await db.createProduct(`copies ${Math.random().toString(36).slice(2)}`);
    expect(await proofPlaceOf(bare)).toBe("dev-server");
  });
});
