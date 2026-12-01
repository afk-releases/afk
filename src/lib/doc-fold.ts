/**
 * The block a folded document shows (AFK-1996): its first block of prose.
 * Headings, code fences (a mermaid diagram among them), thematic breaks and
 * tables are passed over, so a document that opens `# Title` and a diagram
 * folds to the sentence under them rather than to their syntax; so is a
 * paragraph that only draws a picture or a card — an image, an asset or a
 * design link — since it has no words to fold to. Blocks are separated by
 * blank lines, as Overview's Goals fold to their first paragraph, and a
 * blank line inside a fence stays inside it. Empty where nothing is left.
 */
export function foldedProse(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fence: string | null = null;
  let block: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === "") fence = null;
      continue;
    }
    const opens = /^(`{3,}|~{3,})/.exec(trimmed);
    if (opens || trimmed === "") {
      if (block.length && !onlyPictures(block)) break;
      block = [];
      if (opens) fence = opens[1];
      continue;
    }
    if (block.length === 0 && skipped(trimmed)) continue;
    block.push(line);
  }
  return onlyPictures(block) ? "" : block.join("\n").trim();
}

function skipped(line: string): boolean {
  return (
    /^#{1,6}(\s|$)/.test(line) ||
    /^([-*_])(\s*\1){2,}$/.test(line) ||
    line.startsWith("|") ||
    /^<!--.*-->$/.test(line)
  );
}

/** Whether a block draws only images, assets or design cards, with no words of its own. */
function onlyPictures(block: string[]): boolean {
  return (
    block
      .join(" ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[[^\]]*\]\((?:asset|design):[^)]*\)/g, "")
      .trim() === ""
  );
}
