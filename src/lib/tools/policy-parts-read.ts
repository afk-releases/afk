import { z } from "zod";
import { policyDocsFor } from "../store/bound/docs";
import { getProduct } from "../store/bound/products";
import { type Doc } from "../domain/documents";
import { partsMet, policyShape, type PolicyShape } from "../policies";

/** `read_doc`'s `paths` and `repo` (AFK-13515): the parts of a policy a set of paths meets, in place of its text. */
export const partsFields = {
  paths: z
    .array(z.string().min(1).max(400))
    .min(1)
    .max(5000)
    .optional()
    .describe(
      "Repo paths, as a branch changes them: on a policy read by part, which the briefing's Policies block lists by its core and parts, this answers in place of the text whether the policy applies to these paths, the headings of its core, and the parts they meet, which a change Verify on them is quoted. Refused on any other document, and beside `section` or `version`.",
    ),
  repo: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("With `paths`: the repo they are in, as the product names it. Needed where the product has more than one."),
};

/** Refuses `paths` beside `section` or `version`, and `repo` without `paths`, before anything is read. */
export function refuseMisplacedPaths({ section, version, paths, repo }: { section?: string; version?: number; paths?: string[]; repo?: string }): void {
  if (paths === undefined) {
    if (repo !== undefined) throw new Error("`repo` says which repo `paths` are in: give `paths` with it. Nothing was read.");
    return;
  }
  const beside = "`paths` names the parts of a policy as it stands, so it takes no `section` or `version`: ask with `paths` alone, then read each part it names by `section`. Nothing was read.";
  if (section !== undefined) throw new Error(beside);
  if (version !== undefined) throw new Error(beside);
}

/** The document whole, or, with `paths`, the parts of the policy it is that they meet. */
export async function wholeOrPartsMet(doc: Doc, paths: string[] | undefined, repo: string | undefined) {
  return paths === undefined ? doc : await policyPartsMet(doc, paths, repo);
}

/**
 * What `read_doc` with `paths` answers (AFK-13515): the parts of a product's
 * policy those paths meet, in the repo named or the product's only one.
 */
async function policyPartsMet(doc: Doc, paths: string[], repo: string | undefined) {
  const shape = await shapedPolicy(doc);
  return { id: doc.id, title: doc.title, ...partsMet(shape, await repoOf(doc.productId!, repo), paths) };
}

/**
 * The shape of a document that is its product's policy: only the one
 * `policyDocsFor` picks for its title answers, the one a change Verify is
 * quoted from, and only where it has a shape.
 */
async function shapedPolicy(doc: Doc): Promise<PolicyShape> {
  const policy = doc.productId ? (await policyDocsFor(doc.productId)).find((p) => p.title.toLowerCase() === doc.title.toLowerCase()) : undefined;
  if (!policy) {
    throw new Error(`"${doc.title}" isn't one of a product's policies, so \`paths\` has no parts to name: it answers on a policy the briefing's Policies block lists by its core and parts. Read this document without \`paths\`. Nothing was matched.`);
  }
  if (policy.id !== doc.id) {
    throw new Error(`This "${doc.title}" isn't the product's policy of that title: the briefing lists ${policy.id}, the one a change Verify is quoted from. Ask \`read_doc\` with \`paths\` on that id. Nothing was matched.`);
  }
  const shape = policyShape(doc.content);
  if (!shape) {
    throw new Error(`The ${doc.title} isn't read by part: it has no \`Applies to:\` line, so no part for \`paths\` to name, and all of it applies to every change. Read it whole, or by \`section\`. Nothing was matched.`);
  }
  return shape;
}

/**
 * The repo `paths` are read in: the one named, or the product's only one. A
 * repo the product doesn't have is refused, since its prefixed globs would
 * quietly match nothing.
 */
async function repoOf(productId: string, repo: string | undefined): Promise<string> {
  const product = await getProduct(productId);
  if (!product) throw new Error("This product has no repo for `paths` to be read in. Nothing was matched.");
  const repos = product.repos.map((r) => r.name);
  const name = product.name;
  const named = repos.map((r) => `\`${r}\``).join(", ");
  if (repos.length === 0) throw new Error(`${name} has no repo for \`paths\` to be read in. Nothing was matched.`);
  if (repo === undefined) {
    if (repos.length > 1) throw new Error(`${name} has more than one repo (${named}): name the one these paths are in as \`repo\`. Nothing was matched.`);
    return repos[0];
  }
  if (!repos.includes(repo)) throw new Error(`\`${repo}\` isn't one of ${name}'s repos, which are ${named}: name one of them as \`repo\`. Nothing was matched.`);
  return repo;
}
