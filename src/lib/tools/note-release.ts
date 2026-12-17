import { z } from "zod";
import { getProduct, listProducts } from "../store/bound/products";
import { recordReleaseRead, relationshipsOf } from "../store/bound/relationships";
import { RELATIONSHIP_KINDS, type Relationship, type RelationshipPin } from "../domain/relationships";
import type { Product } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { globMatches } from "../relationships";
import { run } from "../run-command";
import { defTool, type HarnessTool } from "../harness-tool";

/** How long the consumer's architect's word on a release may be: one phrase, as the card says it. */
export const FINDING_MAX = 200;

const git = (args: string[], cwd: string) => run("git", args, cwd, undefined, 60_000);

/** The watched relationship this product uses from `provider`, of `kind` where it uses more than one. */
async function watchedFrom(productId: string, provider: string, kind: string | undefined): Promise<{ r: Relationship; provider: Product }> {
  const wanted = provider.trim().toLowerCase();
  const products = await listProducts();
  const own = products.find((p) => p.id === productId);
  const found = products.find((p) => p.clientId === own?.clientId && (p.id === provider.trim() || p.slug === wanted || p.name.toLowerCase() === wanted));
  if (!found) throw new Error(`no product ${JSON.stringify(provider)} of this client: read_relationships names the products this one uses`);
  const watched = (await relationshipsOf(productId)).filter((r) => r.providerId === found.id && r.consumerId === productId && r.release);
  const matching = kind ? watched.filter((r) => r.kind === kind) : watched;
  if (matching.length === 0) throw new Error(`this product uses nothing from ${found.name} that names a release ref${kind ? ` of kind ${kind}` : ""}: read_relationships shows each relationship's release`);
  if (matching.length > 1) throw new Error(`this product uses ${matching.length} things from ${found.name} that name a release ref: name the kind, one of ${matching.map((r) => r.kind).join(", ")}`);
  return { r: matching[0], provider: found };
}

/** The release as the mirror holds it: a tag the glob matches, or a commit on the default branch by its whole hash. Throws where the mirror holds none. */
async function releaseIn(r: Relationship, provider: Product, named: string): Promise<string> {
  const release = r.release!;
  const bare = bareRepoPath(provider.slug, release.repo);
  if (release.ref === "tags") {
    if (!globMatches(release.pattern, named)) throw new Error(`${named} doesn't match ${release.pattern}, so it isn't a release of ${provider.name}`);
    if (!(await git(["rev-parse", "--verify", "-q", `refs/tags/${named}^{commit}`], bare)).ok) throw new Error(`${provider.name}'s ${release.repo} mirror has no tag ${named}`);
    return named;
  }
  if (!/^[0-9a-f]{7,40}$/.test(named)) throw new Error(`with main as the release ref, a release is a commit hash of ${provider.name}'s default branch`);
  const full = await git(["rev-parse", "--verify", "-q", `${named}^{commit}`], bare);
  if (!full.ok) throw new Error(`${provider.name}'s ${release.repo} mirror has no commit ${named}`);
  return full.stdout;
}

/**
 * Where the consumer's commit holds the file: one of this product's repos
 * whose copy on afk's remote has the commit with the file at it, and the
 * file mentions a tag release by name. Throws otherwise.
 */
async function pinEvidence(consumer: Product, commit: string, file: string, release: string, byTag: boolean, repo: string | undefined): Promise<{ commit: string; file: string }> {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error("the pin's commit is a commit hash of this product's code");
  const path = file.trim().replace(/^\/+/, "");
  if (!path) throw new Error("the pin names the file that shows the new version");
  const repos = consumer.repos.map((r) => r.name).filter((name) => !repo || name === repo);
  if (repos.length === 0) throw new Error(repo ? `this product has no repo ${repo}` : "this product has no repo to read the pin's commit in");
  for (const name of repos) {
    const bare = bareRepoPath(consumer.slug, name);
    const full = await git(["rev-parse", "--verify", "-q", `${commit}^{commit}`], bare);
    if (!full.ok) continue;
    const shown = await git(["show", `${full.stdout}:${path}`], bare);
    if (!shown.ok) throw new Error(`${name} at ${commit.slice(0, 7)} has no ${path}`);
    const version = release.replace(/^v(?=\d)/, "");
    if (byTag && !shown.stdout.includes(version)) throw new Error(`${path} at ${commit.slice(0, 7)} doesn't mention ${version}, so it doesn't show this product on ${release}`);
    return { commit: full.stdout, file: path };
  }
  throw new Error(`no repo of this product has the commit ${commit}: push it, or name the commit main carries`);
}

/**
 * `note_release` (AFK-2660): the consumer's architect's word on an
 * unmanaged provider's release, which the Relationships card says after the
 * release, and the pin moved once this product's code is on it, naming the
 * commit and the file that show it. No card: a pin is a fact about this
 * product's code, not a change to the contract, and the call is recorded as
 * every tool call is.
 */
export function noteReleaseTool(productId: string): HarnessTool {
  return defTool(
    "note_release",
    "Say what a release of a product another team runs means for this product, and move this product's pin on it. When afk tells you that a provider this product uses released past this product's pin, read what changed in its mirror, file a todo on this product where there is work, then call this with the provider, the release, and `finding`: a phrase that follows \"the <this product> architect\" on the Relationships card, such as \"found nothing to change\" or \"filed a todo to send the new header\". Once this product's code is on the release, call it with `pin`: the commit of this product's code and the file in it that shows the new version (with tags, the file must name it), and the pin moves to that release. A release is a tag the relationship's pattern matches, or, with main, a commit hash of the provider's default branch. It writes no card; afk records the call.",
    {
      provider: z.string().min(1).max(200).describe("The product that gives it, by id or name"),
      kind: z.enum(RELATIONSHIP_KINDS).optional().describe("Where this product uses more than one thing from the provider that names a release ref"),
      release: z.string().trim().min(1).max(200).describe("The release: a tag, or with main a commit hash"),
      finding: z.string().trim().min(1).max(FINDING_MAX).optional().describe('What it means, as a phrase after "the <product> architect"'),
      pin: z
        .object({
          commit: z.string().trim().min(7).max(40).describe("The commit of this product's code that is on the release"),
          file: z.string().trim().min(1).max(400).describe("The file in that commit that shows the new version"),
          repo: z.string().trim().min(1).max(200).optional().describe("Which of this product's repos, where it has more than one"),
        })
        .optional()
        .describe("Moves the pin to this release"),
    },
    async ({ provider, kind, release, finding, pin }) => {
      if (!finding && !pin) throw new Error("say what the release means (finding), move the pin to it (pin), or both");
      const consumer = await getProduct(productId);
      if (!consumer) throw new Error(`no product ${productId}`);
      const { r, provider: from } = await watchedFrom(productId, provider, kind);
      const named = await releaseIn(r, from, release);
      const at = new Date().toISOString();
      let moved: RelationshipPin | null = null;
      if (pin) {
        const evidence = await pinEvidence(consumer, pin.commit, pin.file, named, r.release!.ref === "tags", pin.repo);
        moved = { release: named, ...evidence, at };
      }
      await recordReleaseRead(r.id, finding ? { release: named, finding, at } : null, moved);
      return JSON.stringify({
        provider: from.name,
        release: named,
        ...(finding ? { finding } : {}),
        pin: moved ? { release: moved.release, commit: moved.commit, file: moved.file } : r.pin,
      });
    },
  );
}
