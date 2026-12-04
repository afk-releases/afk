import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Product, ProductRepo } from "./domain/products";
import { heldRecordHead } from "./held-record";
import { RECORD_READ, withinRecordRead } from "./record-deadline";
import type { RouteReads } from "./push-route";

/* What a held repo's git of record holds, read by the Push button's route (AFK-9150). */
const none: RouteReads = { installs: async () => [], held: async () => [], hosts: async () => [], products: async () => [], clientName: async () => "Acme" };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function record(): { bare: string; repo: ProductRepo; product: Product } {
  const root = mkdtempSync(path.join(os.tmpdir(), "afk-push-route-"));
  dirs.push(root);
  const bare = path.join(root, "record.git");
  const work = path.join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { cwd: os.tmpdir() });
  execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: os.tmpdir() });
  execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "release"], { cwd: os.tmpdir() });
  execFileSync("git", ["-C", work, "remote", "add", "origin", bare], { cwd: os.tmpdir() });
  execFileSync("git", ["-C", work, "push", "-q", "origin", "main"], { cwd: os.tmpdir() });
  const repo = { name: "site", localPath: work, remoteUrl: bare, autoPush: false } as unknown as ProductRepo;
  return { bare, repo, product: { name: "Acme", clientId: "acme", repos: [repo] } as unknown as Product };
}

describe("heldRecordHead", () => {
  it("reads the record itself on the checkout's own remote, not the checkout's upstream", async () => {
    const { bare, repo, product } = record();
    // A person's push by hand moved the record; the checkout's origin/main never heard.
    const other = path.join(path.dirname(bare), "other");
    execFileSync("git", ["clone", "-q", bare, other], { cwd: os.tmpdir() });
    execFileSync("git", ["-C", other, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "by hand"], { cwd: os.tmpdir() });
    execFileSync("git", ["-C", other, "push", "-q", "origin", "main"], { cwd: os.tmpdir() });
    const sha = execFileSync("git", ["-C", bare, "rev-parse", "main"], { cwd: os.tmpdir(), encoding: "utf8" }).trim();
    expect(await heldRecordHead(product, repo, "main", none)).toBe(sha);
  });

  it("says null where the record has no such branch", async () => {
    const { repo, product } = record();
    expect(await heldRecordHead(product, repo, "release", none)).toBeNull();
  });

  it("throws where the record can't be read", async () => {
    const { repo, product } = record();
    execFileSync("git", ["-C", repo.localPath, "remote", "set-url", "origin", path.join(os.tmpdir(), "afk-no-such-record.git")], { cwd: os.tmpdir() });
    await expect(heldRecordHead(product, repo, "main", none)).rejects.toThrow();
  });

  it("gives up on a read past its deadline, so a person's request answers in time", async () => {
    const was = RECORD_READ.ms;
    RECORD_READ.ms = 30;
    try {
      const began = Date.now();
      await expect(withinRecordRead(new Promise(() => {}))).rejects.toThrow(/didn't answer within 30 ms/);
      expect(Date.now() - began).toBeLessThan(1000);
      expect(await withinRecordRead(Promise.resolve("abc"))).toBe("abc");
    } finally {
      RECORD_READ.ms = was;
    }
  });
});
