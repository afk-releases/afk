import { parseDesignLink } from "./design-ref";

/**
 * Mark the `design:` links that stand on a line of their own (AFK-2643), so
 * Markdown draws those as the design's card and every other one as a link in
 * the sentence. A line is the stretch of a paragraph between line breaks,
 * hard or soft, so a link alone in its paragraph or list item, alone between
 * breaks, or beside only other design links is on a line of its own. Text
 * around it that is only whitespace doesn't count against it.
 *
 * The mark is a `data-design-card` property on the element, which the `a` and
 * `img` renderers read from their hast node. A hand walk, as `remark-refs`
 * is, so this pulls in no dependency of its own.
 */

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  data?: { hProperties?: Record<string, unknown> };
}

/** The hast property the mark becomes: `node.properties.dataDesignCard`. */
export const DESIGN_CARD_PROPERTY = "dataDesignCard";

export default function remarkDesignLines() {
  return (tree: Node) => walk(tree);
}

function walk(node: Node): void {
  if (node.type === "paragraph") {
    markLines(node.children ?? []);
    return;
  }
  for (const child of node.children ?? []) walk(child);
}

function isDesign(node: Node): boolean {
  return (node.type === "link" || node.type === "image") && parseDesignLink(node.url) !== null;
}

function markLines(children: Node[]): void {
  let designs: Node[] = [];
  let alone = true;
  const end = () => {
    if (alone) {
      for (const d of designs) {
        d.data = { ...d.data, hProperties: { ...d.data?.hProperties, [DESIGN_CARD_PROPERTY]: true } };
      }
    }
    designs = [];
    alone = true;
  };
  for (const child of children) {
    if (child.type === "break") {
      end();
    } else if (child.type === "text") {
      // A soft break is a newline inside the text; each one ends a line.
      const parts = (child.value ?? "").split("\n");
      parts.forEach((part, i) => {
        if (i > 0) end();
        if (part.trim()) alone = false;
      });
    } else if (isDesign(child)) {
      designs.push(child);
    } else {
      alone = false;
    }
  }
  end();
}
