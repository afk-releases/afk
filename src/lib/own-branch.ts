/**
 * A Do's branch as `land` and `wait_for` take it (AFK-8207): the name under
 * `s/<ref>/` on afk's remote, given with or without that prefix. Sessions
 * passed `s/<ref>/<branch>`, as they had pushed it, and afk read
 * `s/<ref>/s/<ref>/<branch>`. Only the session's own ref's prefix comes off,
 * so another ref's branch is still refused as it was.
 */
export function ownBranch(ref: string, branch: string): string {
  const prefix = `s/${ref}/`;
  return branch.startsWith(prefix) && branch.length > prefix.length ? branch.slice(prefix.length) : branch;
}

/** What a branch field says of itself, on `land` and on each of `wait_for`'s. */
export const OWN_BRANCH_FIELD = "Your branch under s/<ref>/ on afk's remote, as you pushed it: with or without the s/<ref>/ prefix";
