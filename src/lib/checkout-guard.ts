import { realpathSync } from "node:fs";
import path from "node:path";
import type { ProductRepo } from "./domain/products";

/**
 * No session's own work belongs in a shared checkout, at any altitude
 * (AFK-353). This is the PreToolUse guard's logic, pulled out of
 * session-manager.ts so it can be tested against real symlinks without
 * dragging in the SDK's hook plumbing.
 */

/**
 * Every tool this guard watches — the ones that can put bytes on disk.
 * Claude Code's, and kiro-cli's own names for its writes (AFK-6743), which a
 * Kiro session's runner maps to `Write` and `Edit` but which the guard also
 * reads as they come, should one ever reach it unmapped.
 */
export const CHECKOUT_GUARD_TOOLS = ["Edit", "Write", "NotebookEdit", "fs_write", "fs_append", "str_replace"] as const;
const KIRO_WRITES = new Set(["fs_write", "fs_append", "str_replace"]);
export const CHECKOUT_GUARD_MATCHER = `^(${CHECKOUT_GUARD_TOOLS.join("|")})$`;

/**
 * Resolves as far through real symlinks as the filesystem allows, then
 * rejoins whatever tail does not exist yet. A brand-new file (Write's
 * ordinary case) has no inode for `realpathSync` to chase, and a worktree's
 * `node_modules` — the repeated mistake this product's own docs name — is
 * exactly a symlink back into the shared checkout, so resolving only the
 * part that exists is not a shortcut, it is the point: an all-or-nothing
 * `realpathSync` would throw on the first and miss the second.
 */
export function realish(p: string): string {
  try {
    return realpathSync(/*turbopackIgnore: true*/ p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return p;
    return path.join(/*turbopackIgnore: true*/ realish(parent), path.basename(p));
  }
}

function contains(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The repo a resolved path sits inside, or null if it is outside every one. */
export function repoContaining(resolvedPath: string, repos: ProductRepo[]): ProductRepo | null {
  for (const repo of repos) {
    if (contains(realish(repo.localPath), resolvedPath)) return repo;
  }
  return null;
}

/** Edit and Write both carry `file_path`; NotebookEdit carries `notebook_path`; kiro-cli's writes carry `path`. */
export function toolTargetPath(toolName: string, toolInput: unknown, cwd: string): string | null {
  const input = toolInput as Record<string, unknown> | null;
  const raw = toolName === "NotebookEdit" ? input?.notebook_path : KIRO_WRITES.has(toolName) ? (input?.path ?? input?.file_path) : input?.file_path;
  if (typeof raw !== "string" || !raw) return null;
  return path.isAbsolute(raw) ? raw : path.resolve(/*turbopackIgnore: true*/ cwd, raw);
}

/**
 * The message names the exact repo and the exact recipe, fetch included —
 * a route sessions already know and use, so the branch left stale is what
 * actually collided today (AFK-336 took a migration number AFK-347 had
 * already landed). Editing around the guard with sed, a heredoc or a script
 * is the hole this guard does not close; naming it here is cheaper than
 * having it rediscovered.
 */
export function checkoutGuardMessage(repo: ProductRepo, rawPath: string, remote?: string | null): string {
  return [
    `Your edit to ${rawPath} would land in ${repo.localPath}, the checkout every session on this product shares and the one its runs serve.`,
    `Your work does not happen there, and another session's uncommitted changes may already be in that file.`,
    ``,
    `Make a clone of your own, from afk's remote (AFK-650), which holds main as it is now:`,
    `  git clone ${remote ?? "<afk's remote, named under the repo in your briefing>"} "$AFK_SCRATCH/<dir>"`,
    ``,
    `Then work there, and push your branch back under s/<ref>/.`,
    ``,
    `Editing the same path with sed, a heredoc or a script is the same mistake, not a way round this.`,
  ].join("\n");
}

/** null lets the call through; a string is the reason to deny it. */
export function checkoutGuardVerdict(
  toolName: string,
  toolInput: unknown,
  cwd: string,
  repos: ProductRepo[],
  remoteOf: (repo: ProductRepo) => string | null = () => null,
): string | null {
  if (!CHECKOUT_GUARD_TOOLS.includes(toolName as (typeof CHECKOUT_GUARD_TOOLS)[number])) {
    return null;
  }
  const target = toolTargetPath(toolName, toolInput, cwd);
  if (!target) return null;
  const repo = repoContaining(realish(target), repos);
  if (!repo) return null;
  return checkoutGuardMessage(repo, target, remoteOf(repo));
}
