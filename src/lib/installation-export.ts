import { parse as parseYaml } from "yaml";
import { DOCS_DECLARATION_PATH } from "./docs-export";
import type { Product, ProductRepo } from "./domain/products";
import { bareRepoPath, prepareBare } from "./git-remote";
import { log } from "./log";
import { run } from "./run-command";

/*
 * Whether a repo's export holds its installation's documents, a leaf of its
 * own (AFK-12919, moved out of lander.ts): the lander's docs export and a
 * Do's park ahead of a landing (park-ahead.ts) both ask it, and the park
 * reached the whole of lander.ts for it. It decides a public repo's refusal,
 * so .afk/guardrails.yaml lists it beside lander.ts.
 */

/**
 * Whether `repo`'s main asks for its installation's set (AFK-4411): a
 * `.afk/docs.yaml` saying `installation: true`, on a repo that isn't public.
 * A public repo's declaration is refused, said on the console, and its export
 * stays afk's own. A file that doesn't parse declares nothing.
 */
export async function installationExport(product: Product, repo: ProductRepo): Promise<boolean> {
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const shown = await run("git", ["show", `HEAD:${DOCS_DECLARATION_PATH}`], bare);
  if (!shown.ok) return false;
  let declared = false;
  try {
    const file: unknown = parseYaml(shown.stdout);
    declared = typeof file === "object" && file !== null && (file as Record<string, unknown>).installation === true;
  } catch {
    return false;
  }
  if (declared && repo.public) {
    log.warn("lander", `docs export ${product.slug}/${repo.name}: ${DOCS_DECLARATION_PATH} asks for the installation's documents, refused on a public repo`);
    return false;
  }
  return declared;
}
