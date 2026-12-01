import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ProductRepo } from "../domain/products";
import { refusedRepo, refusedTokenRetry } from "../git-of-record";
import { landToken } from "../connections/app-routes";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";
import { SECRETS_DIR } from "../repo-path";

/**
 * The delivery gate's read of a repo's git of record (AFK-1060, ADR 0093):
 * what its main names, fetched into `into` in the bare copy at `gitDir`,
 * main being the branch the bare copy's HEAD names (`mainRefOf`). A release
 * branch is never it: where that HEAD names the repo's `releaseBranch`, the
 * unreviewed branch the lander pushes to, the read refuses before it asks
 * the record for anything (AFK-9913).
 * `reviewedMainRefusal` judges a delivery against it, so the read is held as
 * the gate is (AFK-1495): the branch, the repo it is read from and the
 * fetch are all here, and only the App's token comes from outside, minted
 * through the land use of the client's installation (AFK-9812). A token
 * minted for some other repo is refused rather than read with, since the URL
 * is built from the repo's own remote. Where GitHub's git answers
 * "Repository not found", a fresh token is minted after each pause in
 * `refusedTokenRetry` and the read tried again, as the rest of the App's git
 * is (AFK-3048). Null where the record has no main.
 */
export async function readReviewedMain(
  repo: Pick<ProductRepo, "name" | "remoteUrl" | "releaseBranch" | "productId">,
  gitDir: string,
  into: string,
  token: typeof landToken = landToken,
): Promise<string | null> {
  const own = githubOf(repo.remoteUrl);
  if (!own) throw new Error(`${repo.name}'s remote (${repo.remoteUrl ?? "none"}) isn't a GitHub repo, so its git of record's main can't be read`);
  const url = `https://github.com/${own.owner}/${own.repo}.git`;
  // The record's main is the branch afk's own main is: the lander pushes it there under the same name.
  let main: string | null = null;
  for (let i = 0; ; i++) {
    const reach = await token(repo, undefined, i > 0);
    if (reach.owner.toLowerCase() !== own.owner.toLowerCase() || reach.repo.toLowerCase() !== own.repo.toLowerCase()) {
      throw new Error(`afk's App reached ${reach.owner}/${reach.repo} for ${repo.name}, whose remote is ${own.owner}/${own.repo}, so its main wasn't read`);
    }
    main ??= await mainRefOf(gitDir);
    if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}, so its git of record's main can't be named`);
    if (repo.releaseBranch && main === `refs/heads/${repo.releaseBranch}`) {
      throw new Error(`${repo.name}'s bare copy on afk's remote names ${repo.releaseBranch} as main, and that is the release branch the lander pushes to, not the protected main, so it isn't read as reviewed: nothing is delivered until that HEAD names main again`);
    }
    try {
      const remote = await git(["ls-remote", url, main], gitDir, reach.token);
      const sha = remote.split(/\s+/)[0] || null;
      if (!sha) return null;
      await git(["fetch", "--quiet", "--no-tags", url, `+${main}:${into}`], gitDir, reach.token);
      return sha;
    } catch (e) {
      const wait = refusedTokenRetry.delaysMs[i];
      if (refusedRepo(e) && wait !== undefined) {
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      const err = e as { stderr?: string; message: string };
      const refused = refusedRepo(e) && i > 0 ? ` (GitHub refused ${i} fresh token${i === 1 ? "" : "s"} after it too)` : "";
      throw new Error(`Reading ${own.owner}/${own.repo} main as the App failed: ${scrub(String(err.stderr || err.message))}${refused}`);
    }
  }
}

const exec = promisify(execFile);

/** A GitHub remote's owner and name, or null for any other host. */
export function githubOf(remoteUrl: string | null): { owner: string; repo: string } | null {
  const m = remoteUrl?.trim().match(/^(?:ssh:\/\/)?(?:git@github\.com[:/]|https:\/\/(?:[^@/]+@)?github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** git with the App's token in a config file only this process reads, never in argv or the environment. */
async function git(args: string[], cwd: string, token: string): Promise<string> {
  const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "git-as-app");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(/*turbopackIgnore: true*/ dir, `${randomBytes(8).toString("hex")}.gitconfig`);
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  writeFileSync(file, `[http "https://github.com/"]\n\textraHeader = Authorization: Basic ${basic}\n`, { mode: 0o600 });
  try {
    const { stdout } = await exec("git", ["-c", "credential.helper=", "-c", `include.path=${file}`, ...args], {
      cwd,
      timeout: 300_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } finally {
    rmSync(file, { force: true });
  }
}

/** What a stderr says, with anything token-shaped taken out. */
function scrub(text: string): string {
  return text.replace(/(gh[sopu]_|x-access-token:)[A-Za-z0-9_]+/g, "$1[token]").trim();
}
