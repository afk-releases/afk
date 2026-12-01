import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { bareRepoPath } from "./git-remote";
import { platformWorld } from "./await-sweep";
import { CONDITIONS } from "./awaits";

/*
 * AFK-8923. An install wait names a commit of afk's, so `platformWorld`
 * reads it in afk's bare copy whatever product the waiting todo is on. The
 * store is mocked to hold afk's product under a slug of this file's own, and
 * afk's bare is a real one at that slug's path; the process's directory is an
 * empty one, so no case asks the suite's own checkout.
 */
const SLUG = "afk-8923-platform";
const products: Partial<Product>[] = [
  { id: "afk-id", slug: SLUG, status: "active", repos: [{ name: "afk" } as Product["repos"][number]] },
  { id: "other-id", slug: "afk-8923-other", status: "active", repos: [] },
];
vi.mock("./store/bound/products", async (actual) => ({
  ...(await actual<typeof import("./store/bound/products")>()),
  listAllProducts: async () => products,
}));

const root = mkdtempSync(path.join(tmpdir(), "afk-await-carries-"));
const bare = bareRepoPath(SLUG, "afk");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const work = path.join(root, "work");
git(root, "init", "-q", "-b", "main", work);
git(work, "commit", "-q", "--allow-empty", "-m", "awaited");
const awaited = git(work, "rev-parse", "HEAD");
git(work, "commit", "-q", "--allow-empty", "-m", "installed");
const installed = git(work, "rev-parse", "HEAD");

const savedSlug = process.env.AFK_HISTORY_PLATFORM;
beforeAll(() => {
  process.env.AFK_HISTORY_PLATFORM = SLUG;
  rmSync(bare, { recursive: true, force: true });
  mkdirSync(path.dirname(bare), { recursive: true });
  git(root, "clone", "-q", "--bare", work, bare);
  const empty = path.join(root, "empty");
  mkdirSync(empty);
  vi.spyOn(process, "cwd").mockReturnValue(empty);
});
afterAll(() => {
  if (savedSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = savedSlug;
  vi.restoreAllMocks();
  rmSync(bare, { recursive: true, force: true });
});

const on = (productId: string) => ({ productId }) as Todo;

describe("an install wait's commit", () => {
  it("is met on another product's todo through afk's own history", async () => {
    expect(await platformWorld.carries(installed, awaited, on("other-id"))).toBe(true);
    const world = { ...platformWorld, runningCommit: async () => installed };
    expect(await CONDITIONS.install.met!({ kind: "install", commit: awaited } as never, on("other-id"), world)).toBe(`afk runs ${installed.slice(0, 7)}, which carries it`);
  });

  it("is met on a todo of afk's own product", async () => {
    expect(await platformWorld.carries(installed, awaited, on("afk-id"))).toBe(true);
  });

  it("is not met by an install older than it", async () => {
    expect(await platformWorld.carries(awaited, installed, on("other-id"))).toBe(false);
  });

  it("is not met where afk's history lacks the commit", async () => {
    expect(await platformWorld.carries(installed, "e".repeat(40), on("other-id"))).toBe(false);
  });
});
