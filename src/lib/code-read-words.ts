/**
 * The briefing's sources line for a client's code (AFK-9815): what every
 * session of the client may read through the gateway, and how, in the words
 * AFK-9815's table and AFK-9778's ruling of 24 Nov 2026 settled. It names no
 * repo the fence keeps out, since those are another client's.
 */

/** One read use of code as a session's briefing says it. */
export interface CodeRead {
  /** The GitHub owner, or null on another git host. */
  owner: string | null;
  /** The host a repo is cloned from: `github.com`, or the git host's own. */
  host: string;
  /** Repo names under the owner, or paths on the host; `all` for every repo under the owner. */
  repos: string[] | "all";
  /** A classic GitHub token, whose search the gateway holds to the owner. */
  classic: boolean;
  /** Another client's repo sits under the owner, so a search there goes out with no key. */
  fenced: boolean;
}

function and(xs: string[]): string {
  return xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

/** The line for each read use, in order; none where the client reads no code. */
export function codeReadLines(client: string, reads: CodeRead[]): string[] {
  return reads.map((r) => {
    if (!r.owner) {
      const repos = r.repos === "all" ? [] : r.repos;
      return `You may read ${client}'s code, read-only: ${and(repos)} on ${r.host}. Clone it with \`git clone https://${r.host}/<repo>\`. The gateway puts the key in, and refuses a write.`;
    }
    const what = r.repos === "all" ? `every repo under ${r.owner} on GitHub` : `${and(r.repos.map((x) => `${r.owner}/${x}`))} on GitHub`;
    const search = r.fenced
      ? `Search under ${r.owner} goes out with no key.`
      : r.repos !== "all"
        ? "Search only with `repo:` naming one of them."
        : r.classic
          ? `Search only with \`org:${r.owner}\`. A search naming another owner goes out with no key.`
          : null;
    return [
      `You may read ${client}'s code, read-only: ${what}. Clone it with \`git clone https://github.com/${r.owner}/<repo>\`, or use \`gh\`. The gateway puts the key in, and refuses a write and GraphQL.`,
      "Use `gh api` on REST paths: `gh pr` and `gh repo view` go through GraphQL and fail.",
      ...(search ? [search] : []),
    ].join(" ");
  });
}
