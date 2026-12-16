import { randomBytes } from "node:crypto";
import { chmod, lstat, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * How afk's remote enforces the namespace a session may push to (AFK-650,
 * ADR 0056): the branch prefix, the `pre-receive` hook every bare repo
 * carries, and the environment `git http-backend` is given for a push, which
 * is the only place the hook reads its prefix from. Which session pushes
 * where is `push-scope.ts`'s.
 *
 * A module of its own (AFK-2257) so `.afk/guardrails.yaml` holds the hook and
 * what feeds it without holding the rest of `git-remote.ts`, which serves and
 * mirrors the bare repos.
 */

/** What a push may write, and who is pushing: the route's grant. */
export type PushGrant = { prefix: string; user: string };

/** The branch prefix a session may push under, `refs/heads/s/<ref>/`. */
export function pushPrefix(ref: string): string {
  return `refs/heads/s/${ref}/`;
}

/**
 * The biggest file a push may add (AFK-4453): 100 MiB, GitHub's own limit on
 * a file, so nothing refused here could ever have reached the git of record.
 * A crashed process's core in a clone is gigabytes, and a pushed one stayed
 * in the bare repo after it was force-pushed out.
 */
export const MOST_BLOB_BYTES = 100 * 1024 * 1024;

/**
 * The hook every bare repo carries. A push is let through only under the
 * namespace the route names in `AFK_PUSH_PREFIX`; without that variable the
 * hook refuses everything, so a push that did not come through the route, or
 * any future writer that forgets to say who it is, is refused rather than let
 * through. A push the namespace lets through is refused still where it adds
 * a file over MOST_BLOB_BYTES, or where git can't say whether it does. git
 * holds a push's objects in quarantine until the hook passes, so a refused
 * one leaves nothing of it in the repo.
 */
export const PRE_RECEIVE_HOOK = `#!/bin/sh
# afk's remote (AFK-650, ADR 0056): written by afk, and put back at the next
# request wherever it differs, so an edit here does not last. A push is let through only under
# the namespace the route names in AFK_PUSH_PREFIX; without one, nothing is.
# A refused push of a commit is noted in afk-refused, so the namespace's todo
# can't close done while that work is off main (AFK-1557).
prefix="$AFK_PUSH_PREFIX"
if [ -z "$prefix" ]; then
  echo "afk: this push did not come through afk's remote with a session's token, so it is refused" >&2
  exit 1
fi
status=0
news=""
while read -r old new ref; do
  case "$ref" in
    "$prefix"?*) ;;
    *)
      echo "afk: $ref is not yours to push. A session pushes only under $prefix<branch>; only the lander writes main." >&2
      case "$new" in *[!0]*) echo "$(date +%s) $prefix $ref $new" >> "\${GIT_DIR:-.}/afk-refused" 2>/dev/null ;; esac
      status=1
      ;;
  esac
  case "$new" in *[!0]*) news="$news $new" ;; esac
done
[ $status -eq 0 ] && [ -n "$news" ] || exit $status
# A file over the cap (AFK-4453): blob:limit leaves out blobs of that size and
# more, and --filter-print-omitted names each one it left out as ~<sha>.
cap=${MOST_BLOB_BYTES}
if ! big=$(git rev-list --objects --filter=blob:limit=$((cap + 1)) --filter-print-omitted $news --not --all); then
  echo "afk: afk's remote couldn't read what this push adds, so it is refused" >&2
  exit 1
fi
big=$(printf '%s\\n' "$big" | sed -n 's/^~//p')
[ -z "$big" ] && exit 0
all=$(git rev-list --objects $news --not --all)
for sha in $big; do
  size=$(git cat-file -s "$sha")
  file=$(printf '%s\\n' "$all" | sed -n "s/^$sha //p" | head -n 1)
  echo "afk: \${file:-$sha} is $size bytes, over the $((cap / 1048576)) MiB a file pushed to afk's remote may be, so the push is refused." >&2
  echo "afk: take it out and push again: git rm --cached '\${file:-<path>}', git commit --amend (or rebase where an earlier commit added it), then push with --force." >&2
done
exit 1
`;

/** Put the hook into a bare repo wherever what is there differs from it (`putHook`). */
export async function writePushHook(bare: string): Promise<void> {
  await putHook(bare, "pre-receive", PRE_RECEIVE_HOOK);
}

/** The mode every hook afk writes has, exactly. */
const HOOK_MODE = 0o755;

/**
 * Put a hook into a bare repo's `hooks/` (AFK-6447). Where the file there is
 * a regular file at HOOK_MODE holding `text`, nothing is written. Anything
 * else (another text, another mode, a symlink, nothing) is replaced whole:
 * `text` goes into a new file beside it, under a dotted name git never runs,
 * made with `wx` and a random suffix, since the leader and the standby share
 * afk-home and may share a pid, then chmodded, so the umask has no say, and
 * renamed over the hook. A write in place truncates the file first, and git
 * runs a hook it finds empty with `sh`, which exits 0, so a push could pass
 * the namespace unchecked while another request rewrote it; and git can't
 * exec a file open for writing (`ETXTBSY`). By rename the hook's path names
 * the old file or the new, each whole, and no write opens the file git runs.
 *
 * No fsync: the route runs `prepareBare` before every push it serves, so a
 * hook a crash left short is put back before git runs it. Returns whether it
 * wrote. Every call goes through `node:fs/promises`: on a hub the bare repos
 * sit on the replicas' shared volume, where a new leader's first calls wait
 * seconds (AFK-14252).
 */
export async function putHook(bare: string, name: string, text: string): Promise<boolean> {
  const file = path.join(/*turbopackIgnore: true*/ bare, "hooks", name);
  const st = await lstat(/*turbopackIgnore: true*/ file).catch(() => null);
  if (st?.isFile() && (st.mode & 0o7777) === HOOK_MODE && st.size === Buffer.byteLength(text)) {
    const now = await readFile(/*turbopackIgnore: true*/ file, "utf8").catch(() => null);
    if (now === text) return false;
  }
  const tmp = path.join(/*turbopackIgnore: true*/ bare, "hooks", `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = await open(/*turbopackIgnore: true*/ tmp, "wx", HOOK_MODE);
    try {
      await fd.writeFile(text);
    } finally {
      await fd.close();
    }
    await chmod(/*turbopackIgnore: true*/ tmp, HOOK_MODE);
    await rename(/*turbopackIgnore: true*/ tmp, file);
  } catch (e) {
    await rm(/*turbopackIgnore: true*/ tmp, { force: true });
    throw e;
  }
  return true;
}

/**
 * The environment `http-backend` is given for a push: `REMOTE_USER`, without
 * which it refuses receive-pack itself, and the prefix the hook holds it to.
 */
export function pushEnv(push: PushGrant): { REMOTE_USER: string; AFK_PUSH_PREFIX: string } {
  return { REMOTE_USER: push.user, AFK_PUSH_PREFIX: push.prefix };
}
