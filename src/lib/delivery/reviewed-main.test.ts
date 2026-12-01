import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refusedTokenRetry } from "../git-of-record";
import { githubOf, readReviewedMain } from "./reviewed-main";

describe("the delivery gate's read of the record's main (AFK-1495)", () => {
  it("knows a GitHub remote by any of its spellings, and nothing else", () => {
    for (const url of ["git@github.com:acme/app.git", "https://github.com/acme/app.git", "https://github.com/acme/app", "ssh://git@github.com/acme/app.git"]) {
      expect(githubOf(url)).toEqual({ owner: "acme", repo: "app" });
    }
    expect(githubOf("http://127.0.0.1:2350/git/acme/app.git")).toBeNull();
    expect(githubOf("https://gitlab.com/acme/app.git")).toBeNull();
    expect(githubOf(null)).toBeNull();
  });

  it("refuses a token the App minted for another repo, and a remote that isn't GitHub", async () => {
    const repo = { name: "app", remoteUrl: "git@github.com:acme/app.git", releaseBranch: null, productId: "p" };
    await expect(readReviewedMain(repo, "/nowhere", "refs/x", async () => ({ owner: "acme", repo: "other", token: "t" }))).rejects.toThrow(/reached acme\/other for app.*wasn't read/);
    let minted = false;
    const token = async () => {
      minted = true;
      return { owner: "acme", repo: "app", token: "t" };
    };
    await expect(readReviewedMain({ name: "app", remoteUrl: "https://gitlab.com/acme/app.git", releaseBranch: null, productId: "p" }, "/nowhere", "refs/x", token)).rejects.toThrow(/isn't a GitHub repo/);
    expect(minted).toBe(false);
  });

  describe("a token GitHub's git refuses (AFK-3048)", () => {
    let bin: string;
    let saved: NodeJS.ProcessEnv;
    const delays = refusedTokenRetry.delaysMs;
    beforeEach(() => {
      bin = mkdtempSync(path.join(tmpdir(), "afk-fake-git-"));
      saved = { ...process.env };
      process.env.PATH = `${bin}:${saved.PATH}`;
      // Main's name is read through delivery/exec's git, which takes the login shell's PATH (main-ref.ts).
      process.env.AFK_GIT = path.join(bin, "git");
      refusedTokenRetry.delaysMs = [0, 0];
    });
    afterEach(() => {
      process.env = saved;
      refusedTokenRetry.delaysMs = delays;
      rmSync(bin, { recursive: true, force: true });
    });

    /**
     * A stand-in git that logs, for each call, its subcommand, the token in
     * the include file it was given and that file's mode, and answers
     * "Repository not found" while the token is one of `bad`.
     */
    function fakeGit(bad: string[], other = "") {
      const cases = bad.map((t) => `*${Buffer.from(`x-access-token:${t}`).toString("base64")}*) echo "remote: Repository not found. x-access-token:ghs_leak" >&2; exit 128;;`).join("\n  ");
      writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh
[ "$1" = symbolic-ref ] && { echo refs/heads/trunk; exit 0; }
for a in "$@"; do case "$a" in include.path=*) f="\${a#include.path=}";; esac; done
c=$(cat "$f")
sub=$(for a in "$@"; do case "$a" in ls-remote|fetch) echo "$a";; esac; done)
echo "$sub $(stat -c %a "$f") $(echo "$c" | sed -n 's/.*Basic //p' | base64 -d)" >> "${bin}/seen"
case "$c" in
  ${cases}
esac
${other ? `echo "${other}" >&2; exit 128` : 'echo "abc123\trefs/heads/trunk"'}
`,
      );
      chmodSync(path.join(bin, "git"), 0o755);
    }
    const seen = () => readFileSync(path.join(bin, "seen"), "utf8").trim().split("\n");
    const repo = { name: "app", remoteUrl: "git@github.com:acme/app.git", releaseBranch: null, productId: "p" };
    const minting = (tokens: string[]) => {
      const asked: boolean[] = [];
      const token = async (_r: unknown, _f?: unknown, fresh = false) => {
        asked.push(fresh);
        return { owner: "acme", repo: "app", token: tokens[asked.length - 1] };
      };
      return { asked, token };
    };

    it("reads main with a freshly minted token once GitHub refuses the one it has, the token only in a mode-600 include file", async () => {
      fakeGit(["ghs_bad"]);
      const { asked, token } = minting(["ghs_bad", "ghs_good"]);
      await expect(readReviewedMain(repo, bin, "refs/x", token)).resolves.toBe("abc123");
      expect(asked).toEqual([false, true]);
      expect(seen()).toEqual(["ls-remote 600 x-access-token:ghs_bad", "ls-remote 600 x-access-token:ghs_good", "fetch 600 x-access-token:ghs_good"]);
    });

    it("lets the refusal stand after two fresh tokens, saying so, with anything token-shaped taken out", async () => {
      fakeGit(["ghs_bad", "ghs_bad2", "ghs_bad3"]);
      const { asked, token } = minting(["ghs_bad", "ghs_bad2", "ghs_bad3"]);
      const err = await readReviewedMain(repo, bin, "refs/x", token).catch((e: Error) => e);
      expect(String(err)).toMatch(/Repository not found\. x-access-token:\[token\] \(GitHub refused 2 fresh tokens after it too\)$/);
      expect(String(err)).not.toContain("ghs_leak");
      expect(asked).toEqual([false, true, true]);
      expect(seen()).toHaveLength(3);
    });

    it("refuses where the bare copy's HEAD names the release branch, asking the record for nothing (AFK-9913)", async () => {
      fakeGit([]);
      const { asked, token } = minting(["ghs_good"]);
      const err = await readReviewedMain({ ...repo, releaseBranch: "trunk" }, bin, "refs/x", token).catch((e: Error) => e);
      expect(String(err)).toMatch(/names trunk as main, and that is the release branch the lander pushes to, not the protected main/);
      expect(asked).toEqual([false]);
      expect(existsSync(path.join(bin, "seen"))).toBe(false);
    });

    it("reads main where the release branch is some other branch", async () => {
      fakeGit([]);
      const { token } = minting(["ghs_good"]);
      await expect(readReviewedMain({ ...repo, releaseBranch: "afk/line", productId: "p" }, bin, "refs/x", token)).resolves.toBe("abc123");
      expect(seen()).toEqual(["ls-remote 600 x-access-token:ghs_good", "fetch 600 x-access-token:ghs_good"]);
    });

    it("throws any other git failure at once, minting nothing more", async () => {
      fakeGit([], "fatal: unable to access: Could not resolve host: github.com");
      const { asked, token } = minting(["ghs_good"]);
      await expect(readReviewedMain(repo, bin, "refs/x", token)).rejects.toThrow(/Could not resolve host/);
      expect(asked).toEqual([false]);
      expect(seen()).toHaveLength(1);
    });
  });
});
