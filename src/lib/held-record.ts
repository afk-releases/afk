import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type Product, type ProductRepo } from "./domain/products";
import { recordHeadThroughApp } from "./connections/app-routes";
import { gitAsHost, reachHost } from "./git-hosts";
import { heldRouteOf, realRouteReads, type RouteReads } from "./push-route";

/**
 * What a held repo's git of record names on `branch` now, read by
 * {@link heldRouteOf} (AFK-9150): the hub checkout's `origin/<branch>` moves
 * only when afk pushes, so after a person's push by hand only the record
 * itself says what it holds. Null where it has no such branch; a failed read
 * throws, and a caller that can go on without it treats that as unread.
 *
 * The lander reads the same record by the same route (`readRecord` and
 * `recordHeadOf` in lander.ts), but on the repo's landing queue and, for its
 * drift check, by fetching the record's commits into a clone of its own. A
 * person's press can wait on neither, and needs only the head, so this reads
 * it with `ls-remote` alone, writing nothing to any checkout. On the
 * checkout's own remote it reads `origin`, as the lander does, with prompts
 * off, which a public repo answers.
 */
export async function heldRecordHead(
  product: Product,
  repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath" | "productId">,
  branch: string,
  reads: RouteReads = realRouteReads,
): Promise<string | null> {
  const route = await heldRouteOf(product, repo, reads);
  if (route === "app-main") return recordHeadThroughApp(repo, branch, "claim");
  if (route === "own") {
    const { stdout } = await promisify(execFile)("git", ["ls-remote", "origin", `refs/heads/${branch}`], {
      cwd: repo.localPath,
      timeout: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.split(/\s+/)[0] || null;
  }
  const { route: via, remote, url } = reachHost(repo, await reads.hosts(product));
  const r = await gitAsHost(via, remote, ["ls-remote", url, `refs/heads/${branch}`], repo.localPath);
  return r.stdout.split(/\s+/)[0] || null;
}
