import { REF_URL_PREFIX } from "./remark-refs";

/**
 * Mark the refs that stand on a line holding no words of their own (AFK-2089):
 * a table's cell, a list item or a paragraph of refs and punctuation, such as
 * "AFK-1, AFK-2". A comma is no word, so each such ref is an item of a list
 * and a control, which Markdown draws 44pt below `lg`; a ref in a sentence is
 * a link inline in its words, and keeps its size.
 *
 * Words are a letter or a digit, as the accessibility check reads them: in
 * the line's text and inline code, outside any link, since a link's text is a
 * control's own. A line is the block that draws it, a paragraph, a heading or
 * a cell, whose inline content this walks down through emphasis and the like.
 *
 * The mark is a `data-ref-alone` property on the link, which the `a` renderer
 * reads from its hast node. A hand walk, as `remark-refs` is.
 */

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  data?: { hProperties?: Record<string, unknown> };
}

/** The hast property the mark becomes: `node.properties.dataRefAlone`. */
export const REF_ALONE_PROPERTY = "dataRefAlone";

const LINES = new Set(["paragraph", "heading", "tableCell"]);
const WORD = /[\p{L}\p{N}]/u;

export default function remarkRefLines() {
  return (tree: Node) => walk(tree);
}

function walk(node: Node): void {
  if (LINES.has(node.type)) {
    const refs: Node[] = [];
    if (!hasWords(node.children ?? [], refs)) {
      for (const r of refs) r.data = { ...r.data, hProperties: { ...r.data?.hProperties, [REF_ALONE_PROPERTY]: true } };
    }
    return;
  }
  for (const child of node.children ?? []) walk(child);
}

/** Whether these inline nodes hold words outside a link, gathering the refs among them. */
function hasWords(nodes: Node[], refs: Node[]): boolean {
  let words = false;
  for (const n of nodes) {
    if (n.type === "link" || n.type === "linkReference") {
      if (n.url?.startsWith(REF_URL_PREFIX)) refs.push(n);
    } else if (n.type === "text" || n.type === "inlineCode") {
      if (WORD.test(n.value ?? "")) words = true;
    } else if (n.children && hasWords(n.children, refs)) {
      words = true;
    }
  }
  return words;
}
