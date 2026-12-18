import { createHash } from "node:crypto";
import type { Code, Link, List, ListItem, Nodes, Parents, Root, Table } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { storageNodes, type StorageNode } from "./confluence-storage";

/**
 * An artefact's markdown as Confluence's storage format, and that storage
 * drawn back as HTML for the share page (AFK-14484). One converter feeds
 * both, so a reviewer reads the very body Confluence will be sent.
 *
 * Only headings, paragraphs, emphasis, inline code, `http(s)` links, lists,
 * tables, blockquotes, rules, fenced blocks (the code macro) and mermaid
 * fences (an image of an attachment) become markup. Everything else is the
 * words written in the source, escaped, and a link that isn't `http(s)` is
 * its words alone, so no `ac:` macro, `ri:` resource or tag a session writes
 * reaches Confluence or the share page.
 */

/**
 * Every escape both halves make, by where it is made. Each is read per call,
 * so the suite can drop any one and see a case fail (criterion 8).
 */
export const ESCAPES: { text: Record<string, string>; attribute: Record<string, string>; cdata: Record<string, string>; forbidden: RegExp } = {
  text: { "&": "&amp;", "<": "&lt;", ">": "&gt;" },
  attribute: { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" },
  cdata: { "]]>": "]]]]><![CDATA[>" },
  // What XML 1.0 forbids, which no escape makes well-formed: C0 controls but tab, LF and CR, lone surrogates, U+FFFE and U+FFFF.
  forbidden: /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
};

const allowed = (s: string) => s.replace(ESCAPES.forbidden, "");
const escText = (s: string) => allowed(s).replace(/[&<>]/g, (c) => ESCAPES.text[c] ?? c);
const escAttr = (s: string) => allowed(s).replace(/[&<>"]/g, (c) => ESCAPES.attribute[c] ?? c);
const cdata = (s: string) => `<![CDATA[${allowed(s).replaceAll("]]>", ESCAPES.cdata["]]>"] ?? "]]>")}]]>`;

const HTTP = /^https?:\/\//i;

/** A mermaid fence's attachment: the SHA-256 of its source, as part C names the PNG it keeps. */
export function diagramFile(source: string): string {
  return `${createHash("sha256").update(source).digest("hex")}.png`;
}

/** A diagram's text alternative: its `accTitle` and `accDescr` (one line or a `{ … }` block), else "Diagram n". */
export function diagramAlt(source: string, n: number): string {
  const title = /^\s*accTitle\s*:\s*(.+)$/m.exec(source)?.[1].trim();
  const block = /^\s*accDescr\s*\{([^}]*)\}/m.exec(source)?.[1];
  const line = /^\s*accDescr\s*:\s*(.+)$/m.exec(source)?.[1];
  const descr = (block ?? line)?.replace(/\s+/g, " ").trim();
  return [title, descr].filter(Boolean).join(" — ") || `Diagram ${n}`;
}

/** Markdown as remark-gfm reads it, with each node's place in the source. */
export function markdownTree(markdown: string): Root {
  return unified().use(remarkParse).use(remarkGfm).parse(markdown);
}

type Ctx = { source: string; diagrams: number };

/** The words a node was written with, escaped: how everything outside the list comes out. */
function written(node: Nodes, ctx: Ctx): string {
  const { start, end } = node.position!;
  return escText(ctx.source.slice(start.offset, end.offset));
}

const kids = (node: Parents, ctx: Ctx) => node.children.map((c) => storageOfNode(c, ctx)).join("");

function codeMacro(node: Code, ctx: Ctx): string {
  if (node.lang === "mermaid") {
    ctx.diagrams += 1;
    const alt = escAttr(diagramAlt(node.value, ctx.diagrams));
    return `<p><ac:image ac:alt="${alt}"><ri:attachment ri:filename="${diagramFile(node.value)}" /></ac:image></p>`;
  }
  const language = node.lang ? `<ac:parameter ac:name="language">${escText(node.lang)}</ac:parameter>` : "";
  return `<ac:structured-macro ac:name="code">${language}<ac:plain-text-body>${cdata(node.value)}</ac:plain-text-body></ac:structured-macro>`;
}

function listOf(node: List, ctx: Ctx): string {
  if (!node.ordered) return `<ul>${kids(node, ctx)}</ul>`;
  const start = node.start != null && node.start !== 1 ? ` start="${escAttr(String(node.start))}"` : "";
  return `<ol${start}>${kids(node, ctx)}</ol>`;
}

/** A list item; a task item's box stays the words it was written as. */
function itemOf(node: ListItem, ctx: Ctx): string {
  const box = node.checked == null ? "" : node.checked ? "[x] " : "[ ] ";
  const [first, ...rest] = node.children;
  if (box && first?.type === "paragraph") return `<li><p>${box}${kids(first, ctx)}</p>${blocks({ ...node, children: rest }, ctx)}</li>`;
  return `<li>${box}${blocks(node, ctx)}</li>`;
}

function tableOf(node: Table, ctx: Ctx): string {
  const rows = node.children.map((row, i) => {
    const cell = i === 0 ? "th" : "td";
    return `<tr>${row.children.map((c) => `<${cell}>${kids(c, ctx)}</${cell}>`).join("")}</tr>`;
  });
  return `<table><tbody>${rows.join("")}</tbody></table>`;
}

const linkOf = (node: Link, ctx: Ctx) => (HTTP.test(node.url) ? `<a href="${escAttr(node.url)}">${kids(node, ctx)}</a>` : kids(node, ctx));

/** How each node in the list becomes storage; a node it lacks is its written words. */
const STORAGE: { [K in Nodes["type"]]?: (node: Extract<Nodes, { type: K }>, ctx: Ctx) => string } = {
  root: blocks,
  heading: (node, ctx) => `<h${node.depth}>${kids(node, ctx)}</h${node.depth}>`,
  paragraph: (node, ctx) => `<p>${kids(node, ctx)}</p>`,
  text: (node) => escText(node.value),
  emphasis: (node, ctx) => `<em>${kids(node, ctx)}</em>`,
  strong: (node, ctx) => `<strong>${kids(node, ctx)}</strong>`,
  inlineCode: (node) => `<code>${escText(node.value)}</code>`,
  break: () => "<br />",
  link: linkOf,
  list: listOf,
  listItem: itemOf,
  table: tableOf,
  blockquote: (node, ctx) => `<blockquote>${blocks(node, ctx)}</blockquote>`,
  thematicBreak: () => "<hr />",
  code: codeMacro,
};

function storageOfNode(node: Nodes, ctx: Ctx): string {
  const make = STORAGE[node.type] as ((n: Nodes, c: Ctx) => string) | undefined;
  return make ? make(node, ctx) : written(node, ctx);
}

/** A container's blocks, where a node outside the list, such as raw HTML or a footnote, stands as a paragraph of its words. */
function blocks(node: Parents, ctx: Ctx): string {
  return node.children.map((c) => (c.type in STORAGE ? storageOfNode(c, ctx) : `<p>${written(c, ctx)}</p>`)).join("");
}

/** An artefact's markdown as Confluence's storage format (AFK-14484). */
export function markdownStorage(markdown: string): string {
  return storageOfNode(markdownTree(markdown), { source: markdown, diagrams: 0 });
}

type Element = Extract<StorageNode, { kind: "element" }>;

/** The elements the share page draws as themselves, with no attribute; `a`, `ol`, the code macro and an image are drawn apart. */
const SAME = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "em", "strong", "code", "ul", "li", "table", "thead", "tbody", "tr", "th", "td", "blockquote"]);
const VOID = new Set(["hr", "br"]);

type HtmlCtx = { imageUrl: (file: string) => string | null };

const childOf = (el: Element, name: string) => el.children.find((c): c is Element => c.kind === "element" && c.name === name);
const textOf = (nodes: StorageNode[]): string => nodes.map((n) => (n.kind === "element" ? textOf(n.children) : n.text)).join("");
const htmlKids = (el: Element, ctx: HtmlCtx) => el.children.map((c) => htmlOf(c, ctx)).join("");

/** A code macro as `pre`; any other macro as the words it holds. */
function macroHtml(el: Element, ctx: HtmlCtx): string {
  const body = childOf(el, "ac:plain-text-body");
  return el.attrs["ac:name"] === "code" && body ? `<pre><code>${escText(textOf(body.children))}</code></pre>` : htmlKids(el, ctx);
}

/** An attachment's image as the URL the caller gives, with its alt; one the caller can't serve is its alt as words. */
function imageHtml(el: Element, ctx: HtmlCtx): string {
  const alt = el.attrs["ac:alt"] ?? "";
  const file = childOf(el, "ri:attachment")?.attrs["ri:filename"];
  const src = file ? ctx.imageUrl(file) : null;
  return src ? `<img src="${escAttr(src)}" alt="${escAttr(alt)}">` : escText(alt);
}

function anchorHtml(el: Element, ctx: HtmlCtx): string {
  const href = el.attrs.href ?? "";
  return HTTP.test(href) ? `<a href="${escAttr(href)}">${htmlKids(el, ctx)}</a>` : htmlKids(el, ctx);
}

function orderedHtml(el: Element, ctx: HtmlCtx): string {
  const start = /^\d+$/.test(el.attrs.start ?? "") ? ` start="${el.attrs.start}"` : "";
  return `<ol${start}>${htmlKids(el, ctx)}</ol>`;
}

const DRAWN: Record<string, (el: Element, ctx: HtmlCtx) => string> = {
  a: anchorHtml,
  ol: orderedHtml,
  "ac:structured-macro": macroHtml,
  "ac:image": imageHtml,
};

/** One storage node as HTML: an element outside the allowlist is its children, so its words, and every text is escaped again. */
function htmlOf(node: StorageNode, ctx: HtmlCtx): string {
  if (node.kind !== "element") return escText(node.text);
  if (SAME.has(node.name)) return `<${node.name}>${htmlKids(node, ctx)}</${node.name}>`;
  if (VOID.has(node.name)) return `<${node.name}>`;
  const drawn = DRAWN[node.name];
  return drawn ? drawn(node, ctx) : htmlKids(node, ctx);
}

/**
 * A storage body as HTML for the share page (AFK-14484): it walks the
 * storage tree and emits only the allowlist's elements and attributes, never
 * re-reading any text as markup. `imageUrl` names where each diagram's PNG
 * is served.
 */
export function storageHtml(storage: string, { imageUrl }: HtmlCtx): string {
  return storageNodes(storage)
    .map((n) => htmlOf(n, { imageUrl }))
    .join("");
}
