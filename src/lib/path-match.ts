/**
 * The repo-path globs that checks, the public guard and policies read
 * (AFK-1559), as a leaf (AFK-8351): what a check may hand back is decided by
 * it, so it is guardrail code, and a test that loads hand-back.ts loads
 * nothing of the store through it. public-guard.ts re-exports it.
 */

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a repo path is one `patterns` names (AFK-1559), as git's `:(glob)`
 * reads one: `*` and `?` stay within a directory, `**` crosses them, and a
 * dotfile is a file like any other. A pattern with neither names a file, or a
 * directory and everything under it. No patterns names every path.
 */
export function pathMatcher(patterns: string[] | undefined): (p: string) => boolean {
  if (!patterns || patterns.length === 0) return () => true;
  const res = patterns.map((raw) => {
    const pat = raw.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!/[*?]/.test(pat)) return new RegExp(`^${escape(pat)}(?:/.*)?$`);
    let re = "";
    for (let i = 0; i < pat.length; i++) {
      if (pat.startsWith("**/", i)) {
        re += "(?:.*/)?";
        i += 2;
      } else if (pat.startsWith("**", i)) {
        re += ".*";
        i += 1;
      } else if (pat[i] === "*") re += "[^/]*";
      else if (pat[i] === "?") re += "[^/]";
      else re += escape(pat[i]);
    }
    return new RegExp(`^${re}$`);
  });
  return (p) => res.some((r) => r.test(p));
}
