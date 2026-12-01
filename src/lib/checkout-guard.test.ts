import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHECKOUT_GUARD_MATCHER,
  checkoutGuardVerdict,
  realish,
  repoContaining,
  toolTargetPath,
} from "./checkout-guard";
import type { ProductRepo } from "./domain/products";

function aRepo(localPath: string, overrides: Partial<ProductRepo> = {}): ProductRepo {
  return {
    id: "repo-1",
    productId: "product-1",
    name: "afk",
    remoteUrl: null,
    autoPush: true,
    lander: false,
    toolchain: false,
    dco: false,
    public: false,
    releaseBranch: null,
    pushBranch: null,
    pullRequests: null,
    lastArchPassCommit: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    localPath,
    cloned: true,
    ...overrides,
  };
}

describe("CHECKOUT_GUARD_MATCHER", () => {
  it("matches exactly the tools that write bytes to disk", () => {
    const re = new RegExp(CHECKOUT_GUARD_MATCHER);
    expect(re.test("Edit")).toBe(true);
    expect(re.test("Write")).toBe(true);
    expect(re.test("NotebookEdit")).toBe(true);
    expect(re.test("Read")).toBe(false);
    expect(re.test("Bash")).toBe(false);
    expect(re.test("EditSomethingElse")).toBe(false);
  });
});

describe("toolTargetPath", () => {
  it("reads file_path for Edit and Write", () => {
    expect(toolTargetPath("Edit", { file_path: "/a/b.ts" }, "/cwd")).toBe("/a/b.ts");
    expect(toolTargetPath("Write", { file_path: "/a/b.ts" }, "/cwd")).toBe("/a/b.ts");
  });

  it("reads notebook_path for NotebookEdit, not file_path", () => {
    expect(toolTargetPath("NotebookEdit", { notebook_path: "/a/b.ipynb" }, "/cwd")).toBe(
      "/a/b.ipynb",
    );
    expect(toolTargetPath("NotebookEdit", { file_path: "/a/b.ipynb" }, "/cwd")).toBeNull();
  });

  it("resolves a relative path against cwd", () => {
    expect(toolTargetPath("Write", { file_path: "b.ts" }, "/a")).toBe("/a/b.ts");
  });

  it("is null with nothing to go on", () => {
    expect(toolTargetPath("Edit", {}, "/cwd")).toBeNull();
    expect(toolTargetPath("Edit", { file_path: 12 }, "/cwd")).toBeNull();
  });
});

describe("repoContaining — no filesystem involved", () => {
  it("matches a path strictly inside a repo's localPath", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    expect(repoContaining("/Users/avery/.afk/products/afk/afk/src/lib/db.ts", [repo])).toBe(
      repo,
    );
  });

  it("matches the repo root itself", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    expect(repoContaining("/Users/avery/.afk/products/afk/afk", [repo])).toBe(repo);
  });

  it("does not match a sibling repo whose name is a prefix", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    expect(
      repoContaining("/Users/avery/.afk/products/afk/afk-docs/README.md", [repo]),
    ).toBeNull();
  });

  it("does not match a worktree elsewhere", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    expect(repoContaining("/private/tmp/scratch/afk-353/src/lib/db.ts", [repo])).toBeNull();
  });

  it("checks every repo given, so a caller can pass active and archived together", () => {
    const active = aRepo("/Users/avery/.afk/products/afk/afk", { name: "afk" });
    const archived = aRepo("/Users/avery/.afk/products/afk/old-api", {
      name: "old-api",
      archivedAt: "2026-08-01T00:00:00.000Z",
    });
    expect(
      repoContaining("/Users/avery/.afk/products/afk/old-api/main.go", [active, archived]),
    ).toBe(archived);
  });
});

describe("realish and repoContaining — real symlinks on disk", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  it("resolves a symlinked directory before comparing, so a worktree's node_modules cannot point back into the shared checkout unseen", () => {
    root = mkdtempSync(path.join(tmpdir(), "afk-checkout-guard-"));
    const shared = path.join(root, "shared-checkout");
    const worktree = path.join(root, "worktree");
    mkdirSync(shared, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    // The repeated mistake this product's own docs name: symlinking a
    // worktree's node_modules back at the shared checkout's.
    symlinkSync(shared, path.join(worktree, "node_modules"));

    const repo = aRepo(shared);
    const rawEditPath = path.join(worktree, "node_modules", "some-pkg", "index.js");
    expect(repoContaining(realish(rawEditPath), [repo])).toBe(repo);
  });

  it("does not flag a path that is genuinely outside, symlink or not", () => {
    root = mkdtempSync(path.join(tmpdir(), "afk-checkout-guard-"));
    const shared = path.join(root, "shared-checkout");
    const worktree = path.join(root, "worktree");
    mkdirSync(shared, { recursive: true });
    mkdirSync(worktree, { recursive: true });

    const repo = aRepo(shared);
    expect(repoContaining(realish(path.join(worktree, "src", "db.ts")), [repo])).toBeNull();
  });

  it("resolves a real symlink on the repo's own side too", () => {
    root = mkdtempSync(path.join(tmpdir(), "afk-checkout-guard-"));
    const real = path.join(root, "real-checkout");
    const linked = path.join(root, "linked-checkout");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, linked);

    const repo = aRepo(linked);
    expect(repoContaining(realish(path.join(real, "src", "db.ts")), [repo])).toBe(repo);
  });

  it("a brand-new file (Write's ordinary case) resolves through its existing ancestors", () => {
    root = mkdtempSync(path.join(tmpdir(), "afk-checkout-guard-"));
    const shared = path.join(root, "shared-checkout");
    mkdirSync(path.join(shared, "src"), { recursive: true });

    const repo = aRepo(shared);
    const brandNew = path.join(shared, "src", "new-file-that-does-not-exist-yet.ts");
    expect(repoContaining(realish(brandNew), [repo])).toBe(repo);
  });

  it("a repo whose checkout does not exist on disk yet still compares by string, never throws", () => {
    const repo = aRepo("/nonexistent/never-cloned-repo");
    expect(() =>
      repoContaining(realish("/nonexistent/never-cloned-repo/file.ts"), [repo]),
    ).not.toThrow();
    expect(repoContaining(realish("/nonexistent/never-cloned-repo/file.ts"), [repo])).toBe(repo);
  });
});

describe("checkoutGuardVerdict", () => {
  it("denies an Edit whose path resolves inside a registered checkout, naming the repo and the recipe", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    const reason = checkoutGuardVerdict(
      "Edit",
      { file_path: "/Users/avery/.afk/products/afk/afk/src/lib/db.ts" },
      "/Users/avery/.afk/products/afk",
      [repo],
    );
    expect(reason).toContain("/Users/avery/.afk/products/afk/afk");
    expect(reason).toContain("git clone <afk's remote");
    expect(reason).not.toContain("worktree add");
    expect(reason).toContain("sed, a heredoc or a script");
  });

  it("names afk's remote for the repo where it is known", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    const reason = checkoutGuardVerdict(
      "Write",
      { file_path: "/Users/avery/.afk/products/afk/afk/src/x.ts" },
      "/Users/avery/.afk/products/afk",
      [repo],
      () => "http://127.0.0.1:2350/git/afk/afk.git",
    );
    expect(reason).toContain("git clone http://127.0.0.1:2350/git/afk/afk.git \"$AFK_SCRATCH/<dir>\"");
  });

  it("allows an Edit inside a worktree under the scratchpad", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    const reason = checkoutGuardVerdict(
      "Edit",
      { file_path: "/private/tmp/claude-501/scratch/afk-353/src/lib/db.ts" },
      "/private/tmp/claude-501/scratch/afk-353",
      [repo],
    );
    expect(reason).toBeNull();
  });

  it("allows a tool this guard does not watch, even at the same path", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    const reason = checkoutGuardVerdict(
      "Read",
      { file_path: "/Users/avery/.afk/products/afk/afk/src/lib/db.ts" },
      "/Users/avery/.afk/products/afk",
      [repo],
    );
    expect(reason).toBeNull();
  });

  it("denies a NotebookEdit by its own path field", () => {
    const repo = aRepo("/Users/avery/.afk/products/afk/afk");
    const reason = checkoutGuardVerdict(
      "NotebookEdit",
      { notebook_path: "/Users/avery/.afk/products/afk/afk/notes.ipynb" },
      "/Users/avery/.afk/products/afk",
      [repo],
    );
    expect(reason).not.toBeNull();
  });
});
