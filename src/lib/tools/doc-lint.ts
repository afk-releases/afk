import { getClient } from "../store/bound/clients";
import { existingDocIds, treeDocsWithContent } from "../store/bound/docs";
import { todoPrefixFor } from "../store/bound/products";
import { docLinkIds, lintDocs, NARRATION_DENSE_AT } from "../doc-lint";
import { DOC_SPLIT_AT } from "./docs";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The document lint (AFK-1973), for the codebase pass and the tech lead, who
 * keeps it. Its own product's tree only, as read_rule_use is, so no input
 * names another; a role's documents are left out, as the tree listing leaves
 * them out and the pass can't write them.
 */
export function docLintTools(productId: string): HarnessTool[] {
  return [
    defTool(
      "lint_docs",
      `Lint this product's document tree: what a codebase pass's Documents step fixes. Returns four lists, each with the document's id, title and folder, most to fix first: \`brokenLinks\`, each \`doc:\` link (markdown or bare) to an id no document has, at any altitude; \`overSize\`, documents past ${DOC_SPLIT_AT.toLocaleString("en-GB")} characters, every policy left out, since a policy states no size; \`noDescription\`, documents with no one-line description; and \`narration\`, documents with ${NARRATION_DENSE_AT} or more phrases that date the text by a ref ("since AFK-n", "before AFK-n", "until AFK-n", "as of AFK-n", "prior to AFK-n"), with that count, every ref the document carries, and \`adr\` where it is an ADR, whose dated history is the record of its decision. A role's own documents are not in the tree, and not linted. It writes nothing.`,
      {},
      async () => {
        const product = await requireProduct(productId);
        const docs = await treeDocsWithContent(productId);
        const exists = await existingDocIds([...new Set(docs.flatMap((d) => docLinkIds(d.content)))]);
        const client = await getClient(product.clientId);
        const prefixes = [(await todoPrefixFor(productId)).prefix, ...(client?.todoPrefix ? [client.todoPrefix] : [])];
        return JSON.stringify({ product: product.name, ...lintDocs(docs, exists, { splitAt: DOC_SPLIT_AT, prefixes }) });
      },
    ),
  ];
}
