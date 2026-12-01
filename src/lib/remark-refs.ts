import { findRefs } from "./refs";

/**
 * Turn bare refs in prose — "blocked on TASK-203" — into links, with no link
 * syntax for anyone to remember. This is the payoff for distinct prefixes: the
 * match is unambiguous enough to run over every task body and document in the
 * store.
 *
 * `prefixes` are the todo prefixes clients and products have chosen
 * (TODO-121), on top of the built-in eight this always knows. Passing them is
 * what keeps the match unambiguous: matching any uppercase-hyphen-digits shape
 * instead would turn UTF-8 and ISO-8601 into links to nowhere.
 *
 * Written as a hand walk rather than with unist-util-visit so this pulls in no
 * dependency of its own; the tree shape it needs is three fields deep.
 */

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
}

/** The href a linked ref gets; Markdown's `a` renderer resolves the scheme. */
export const REF_URL_PREFIX = "ref:";

export default function remarkRefs(prefixes: readonly string[] = []) {
  return (tree: Node) => walk(tree, prefixes);
}

function walk(node: Node, prefixes: readonly string[]): void {
  if (!node.children) return;
  // Text inside an existing link is left alone — no links inside links. Code
  // and inlineCode hold no `text` children, so they are skipped for free.
  if (node.type === "link" || node.type === "linkReference") return;
  const out: Node[] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type !== "text" || !child.value) {
      walk(child, prefixes);
      out.push(child);
      continue;
    }
    const split = splitRefs(child.value, prefixes);
    if (split) {
      changed = true;
      out.push(...split);
    } else {
      out.push(child);
    }
  }
  if (changed) node.children = out;
}

/** Split one text value into text and link nodes, or null when it holds no refs. */
function splitRefs(value: string, prefixes: readonly string[]): Node[] | null {
  const nodes: Node[] = [];
  let last = 0;
  for (const { index, length, ref } of findRefs(value, prefixes)) {
    if (index > last) {
      nodes.push({ type: "text", value: value.slice(last, index) });
    }
    nodes.push({
      type: "link",
      url: `${REF_URL_PREFIX}${ref}`,
      children: [{ type: "text", value: ref }],
    });
    last = index + length;
  }
  if (nodes.length === 0) return null;
  if (last < value.length) nodes.push({ type: "text", value: value.slice(last) });
  return nodes;
}
