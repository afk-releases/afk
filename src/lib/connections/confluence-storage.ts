import { characterEntities } from "character-entities";

/**
 * Confluence's storage format read for a session (AFK-10318): the page's
 * XHTML, with its `ac:` macros and `ri:` resources, parsed in one pass into
 * a tree and written as markdown, so a code macro stays a fenced block, a
 * link to another page keeps a target `read_wiki_page` follows, a `<time>`
 * keeps its date, and a table its rows. A search's excerpt takes the same
 * tree as one plain line.
 *
 * The tokenizer is tolerant rather than strict, as storage from an editor
 * is: an end tag closes whatever it finds open on the way back to its start
 * tag, a stray one is dropped, and a document left open is closed at its end.
 */

export type StorageNode =
  | { kind: "text"; text: string }
  | { kind: "cdata"; text: string }
  | { kind: "element"; name: string; attrs: Record<string, string>; children: StorageNode[] };

type Element = Extract<StorageNode, { kind: "element" }>;

const VOID = new Set(["br", "hr", "img", "col", "input", "meta", "link", "wbr", "area", "base", "source"]);

/** Every HTML named and numeric character reference decoded; an unknown one left as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, ref: string) => {
    if (ref[0] !== "#") return Object.hasOwn(characterEntities, ref) ? characterEntities[ref] : whole;
    const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
    return String.fromCodePoint(code);
  });
}

function attrsOf(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;
  for (let m; (m = re.exec(source)); ) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

/** Storage XHTML as a tree of elements, text and CDATA, its entities decoded. */
export function storageNodes(storage: string): StorageNode[] {
  const root: Element = { kind: "element", name: "", attrs: {}, children: [] };
  const open: Element[] = [root];
  const top = () => open[open.length - 1];
  const text = (t: string) => {
    if (t) top().children.push({ kind: "text", text: decodeEntities(t) });
  };
  // A start or end tag at `lastIndex`, its attributes' quoted values free to hold `>`: one per call, since `lastIndex` is state.
  const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
  // No tag starts past the last `>`, so a stray `<` there is text at once rather than a scan to the end.
  const lastClose = storage.lastIndexOf(">");
  let i = 0;
  while (i < storage.length) {
    const lt = storage.indexOf("<", i);
    if (lt < 0) {
      text(storage.slice(i));
      break;
    }
    text(storage.slice(i, lt));
    if (storage.startsWith("<![CDATA[", lt)) {
      const end = storage.indexOf("]]>", lt + 9);
      top().children.push({ kind: "cdata", text: storage.slice(lt + 9, end < 0 ? storage.length : end) });
      i = end < 0 ? storage.length : end + 3;
      continue;
    }
    if (storage.startsWith("<!--", lt)) {
      const end = storage.indexOf("-->", lt + 4);
      i = end < 0 ? storage.length : end + 3;
      continue;
    }
    if (storage[lt + 1] === "!" || storage[lt + 1] === "?") {
      const end = storage.indexOf(">", lt);
      i = end < 0 ? storage.length : end + 1;
      continue;
    }
    TAG.lastIndex = lt;
    const tag = lt < lastClose ? TAG.exec(storage) : null;
    if (!tag) {
      text("<");
      i = lt + 1;
      continue;
    }
    i = lt + tag[0].length;
    const name = tag[2].toLowerCase();
    if (tag[1]) {
      const at = open.map((e) => e.name).lastIndexOf(name);
      if (at > 0) open.length = at;
      continue;
    }
    const selfClosed = /\/\s*$/.test(tag[3]);
    const el: Element = { kind: "element", name, attrs: attrsOf(tag[3].replace(/\/\s*$/, "")), children: [] };
    top().children.push(el);
    if (!selfClosed && !VOID.has(name)) open.push(el);
  }
  return root.children;
}

const HEADING = /^h([1-6])$/;
const CALLOUTS: Record<string, string> = { info: "INFO", note: "NOTE", tip: "TIP", warning: "WARNING" };
const CODE_MACROS = new Set(["code", "noformat"]);

/** The page link's target `read_wiki_page` takes: `confluence:<id>`, or `confluence:SPACE/Title`. */
function pageTarget(title: string, space: string): string {
  return `confluence:${space ? `${space}/` : ""}${title}`;
}

/**
 * A markdown link that always parses: its destination in angle brackets, so a
 * title with a space or a parenthesis stays one, and the brackets and
 * backslashes in its label escaped, so a label ending in `\` can't escape
 * the closing bracket (AFK-10334).
 */
function mdLink(label: string, target: string): string {
  return `[${label.replace(/[[\]\\]/g, "\\$&")}](<${target.replace(/[<>\\]/g, "\\$&")}>)`;
}

/** A page's id from an `<a href>` into Confluence, where it names one. */
function linkedPageId(href: string): string | null {
  const m = /\/wiki\/(?:spaces\/[^/]+\/pages|pages)\/(\d+)(?:[/?#]|$)/.exec(href) ?? /[?&]pageId=(\d+)/.exec(href);
  return m ? m[1] : null;
}

const childEls = (el: Element, name?: string) => el.children.filter((c): c is Element => c.kind === "element" && (!name || c.name === name));
const firstEl = (el: Element, name: string) => childEls(el, name)[0];

/** A macro's parameters, by name: the unnamed one as `""`. */
function paramsOf(el: Element): Record<string, string> {
  const params: Record<string, string> = {};
  for (const p of childEls(el, "ac:parameter")) params[p.attrs["ac:name"] ?? ""] = plainOf(p.children).trim();
  return params;
}

/** The raw text a node holds, CDATA included, with no markup. */
function rawText(nodes: StorageNode[]): string {
  return nodes.map((n) => (n.kind === "element" ? rawText(n.children) : n.text)).join("");
}

function isBlockMacro(el: Element): boolean {
  const name = el.attrs["ac:name"] ?? "";
  return CODE_MACROS.has(name) || !!firstEl(el, "ac:rich-text-body") || (name in CALLOUTS);
}

const BLOCKS = new Set(["p", "ul", "ol", "table", "pre", "blockquote", "hr", "div", "section", "ac:layout", "ac:layout-section", "ac:layout-cell", "ac:task-list", "ac:rich-text-body", "tbody", "thead"]);

function isBlock(n: StorageNode): boolean {
  if (n.kind !== "element") return false;
  if (BLOCKS.has(n.name) || HEADING.test(n.name)) return true;
  return (n.name === "ac:structured-macro" || n.name === "ac:macro") && isBlockMacro(n);
}

type Ctx = { space: string };

/** Inline content as one markdown line, or several where a `<br>` breaks it. */
function inline(nodes: StorageNode[], ctx: Ctx): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind === "text") out += n.text.replace(/\s+/g, " ");
    else if (n.kind === "cdata") out += n.text;
    else out += inlineEl(n, ctx);
  }
  return out;
}

function wrap(mark: string, text: string): string {
  const t = text.trim();
  if (!t) return text;
  const lead = /^\s*/.exec(text)![0] ? " " : "";
  const tail = /\s*$/.exec(text)![0] ? " " : "";
  return `${lead}${mark}${t}${mark}${tail}`;
}

function inlineEl(el: Element, ctx: Ctx): string {
  switch (el.name) {
    case "br":
      return "\n";
    case "strong":
    case "b":
      return wrap("**", inline(el.children, ctx));
    case "em":
    case "i":
      return wrap("*", inline(el.children, ctx));
    case "s":
    case "del":
    case "strike":
      return wrap("~~", inline(el.children, ctx));
    case "code":
      return wrap("`", rawText(el.children).replace(/\s+/g, " "));
    case "time":
      return el.attrs.datetime || inline(el.children, ctx);
    case "a": {
      const label = inline(el.children, ctx).trim();
      const href = el.attrs.href ?? "";
      const id = linkedPageId(href);
      const target = id ? `confluence:${id}` : href;
      if (!target) return label;
      return mdLink(label || target, target);
    }
    case "img":
      return `[image: ${el.attrs.alt || el.attrs.src || "unnamed"}]`;
    case "ac:link":
      return linkOf(el, ctx);
    case "ac:image":
      return `[image: ${imageName(el)}]`;
    case "ac:emoticon":
      return el.attrs["ac:emoji-fallback"] || `:${el.attrs["ac:name"] ?? "emoticon"}:`;
    case "ac:placeholder":
    case "ac:parameter":
      return "";
    case "ac:structured-macro":
    case "ac:macro":
      return isBlockMacro(el) ? ` ${block([el], ctx)} ` : macroInline(el);
    case "ri:page":
    case "ri:attachment":
    case "ri:user":
    case "ri:url":
      return "";
    default:
      if (isBlock(el)) return ` ${block([el], ctx).replace(/\n+/g, " ")} `;
      return inline(el.children, ctx);
  }
}

function imageName(el: Element): string {
  const att = firstEl(el, "ri:attachment");
  const url = firstEl(el, "ri:url");
  return att?.attrs["ri:filename"] || url?.attrs["ri:value"] || el.attrs["ac:alt"] || "unnamed";
}

/** An `ac:link`: to a page, by its title and space; an attachment, a person or an anchor, named. */
function linkOf(el: Element, ctx: Ctx): string {
  const plain = firstEl(el, "ac:plain-text-link-body");
  const rich = firstEl(el, "ac:link-body");
  const body = (plain ? rawText(plain.children) : rich ? inline(rich.children, ctx) : "").trim();
  const page = firstEl(el, "ri:page");
  if (page) {
    const title = page.attrs["ri:content-title"] ?? "";
    const space = page.attrs["ri:space-key"] || ctx.space;
    return mdLink(body || title, pageTarget(title, space));
  }
  const att = firstEl(el, "ri:attachment");
  if (att) return `[attachment: ${body || att.attrs["ri:filename"] || "unnamed"}]`;
  const user = firstEl(el, "ri:user");
  if (user) return body ? `@${body}` : `[user: ${user.attrs["ri:account-id"] || user.attrs["ri:username"] || user.attrs["ri:userkey"] || "unnamed"}]`;
  const url = firstEl(el, "ri:url");
  if (url) return mdLink(body || url.attrs["ri:value"], url.attrs["ri:value"]);
  const anchor = el.attrs["ac:anchor"];
  if (anchor) return mdLink(body || anchor, `#${anchor}`);
  return body;
}

/** A macro with no body, named in place: `[STATUS: APPROVED (Green)]`, `[macro drawio: diagramName=network]`. */
function macroInline(el: Element): string {
  const name = el.attrs["ac:name"] ?? "macro";
  const params = paramsOf(el);
  if (name === "status") return `[STATUS: ${params.title || params[""] || ""}${params.colour || params.color ? ` (${params.colour || params.color})` : ""}]`;
  const plain = firstEl(el, "ac:plain-text-body");
  const listed = Object.entries(params)
    .filter(([, v]) => v)
    .map(([k, v]) => (k ? `${k}=${v}` : v))
    .join(", ");
  const text = plain ? `: ${rawText(plain.children).trim()}` : "";
  return `[macro ${name}${listed ? `: ${listed}` : ""}${text && !listed ? text : ""}]`;
}

function fence(code: string, language: string): string {
  const ticks = "`".repeat(Math.max(3, ...[...code.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)));
  return `${ticks}${language}\n${code.replace(/^\n+|\s+$/g, "")}\n${ticks}`;
}

const quote = (text: string) => text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
const indent = (text: string, by: string) => text.split("\n").map((l, i) => (i === 0 || !l ? l : `${by}${l}`)).join("\n");

function blockMacro(el: Element, ctx: Ctx): string {
  const name = el.attrs["ac:name"] ?? "";
  const params = paramsOf(el);
  if (CODE_MACROS.has(name)) {
    const body = firstEl(el, "ac:plain-text-body");
    return fence(body ? rawText(body.children) : "", params.language ?? "");
  }
  const rich = firstEl(el, "ac:rich-text-body");
  const inner = rich ? block(rich.children, ctx) : "";
  if (name in CALLOUTS || name === "panel") {
    const head = `**${CALLOUTS[name] ?? (params.title || "PANEL").toUpperCase()}:**`;
    const title = name in CALLOUTS && params.title ? ` ${params.title}` : "";
    return quote(`${head}${title}${inner ? (inner.includes("\n") ? `\n${inner}` : ` ${inner}`) : ""}`);
  }
  if (name === "expand") return `**${params.title || "Expand"}**${inner ? `\n\n${inner}` : ""}`;
  const head = macroInline(el);
  return inner ? `${head}\n\n${inner}` : head;
}

function list(el: Element, ctx: Ctx): string {
  const ordered = el.name === "ol";
  let n = Number(el.attrs.start) || 1;
  return childEls(el)
    .filter((li) => li.name === "li")
    .map((li) => {
      const marker = ordered ? `${n++}. ` : "- ";
      return `${marker}${indent(block(li.children, ctx, true), " ".repeat(marker.length))}`;
    })
    .join("\n");
}

function tasks(el: Element, ctx: Ctx): string {
  return childEls(el, "ac:task")
    .map((task) => {
      const done = rawText(firstEl(task, "ac:task-status")?.children ?? []).trim() === "complete";
      const body = firstEl(task, "ac:task-body");
      return `- [${done ? "x" : " "}] ${indent(block(body?.children ?? [], ctx, true), "  ")}`;
    })
    .join("\n");
}

function table(el: Element, ctx: Ctx): string {
  const rows: Element[] = [];
  const walk = (e: Element) => {
    for (const c of childEls(e)) {
      if (c.name === "tr") rows.push(c);
      else if (c.name === "thead" || c.name === "tbody" || c.name === "tfoot") walk(c);
    }
  };
  walk(el);
  if (rows.length === 0) return "";
  const cells = rows.map((r) =>
    childEls(r)
      .filter((c) => c.name === "td" || c.name === "th")
      .map((c) => block(c.children, ctx, true).replace(/\n+/g, " <br> ").replace(/\|/g, "\\|").trim()),
  );
  const width = Math.max(...cells.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  const [head, ...rest] = cells;
  return [line(head), `|${" --- |".repeat(width)}`, ...rest.map(line)].join("\n");
}

function blockEl(el: Element, ctx: Ctx): string {
  const h = HEADING.exec(el.name);
  if (h) return `${"#".repeat(Number(h[1]))} ${inline(el.children, ctx).trim()}`;
  switch (el.name) {
    case "p":
      return lines(inline(el.children, ctx));
    case "ul":
    case "ol":
      return list(el, ctx);
    case "ac:task-list":
      return tasks(el, ctx);
    case "table":
      return table(el, ctx);
    case "pre":
      return fence(rawText(el.children), "");
    case "blockquote":
      return quote(block(el.children, ctx));
    case "hr":
      return "---";
    case "ac:structured-macro":
    case "ac:macro":
      return blockMacro(el, ctx);
    default:
      return block(el.children, ctx);
  }
}

/** Inline markdown with each line trimmed and blank ones dropped. */
function lines(text: string): string {
  return text
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/** Blocks, each its own paragraph; a run of inline content between them is one too. `tight` joins a list item's parts by one line. */
function block(nodes: StorageNode[], ctx: Ctx, tight = false): string {
  const parts: string[] = [];
  let run: StorageNode[] = [];
  const flush = () => {
    const text = lines(inline(run, ctx));
    if (text) parts.push(text);
    run = [];
  };
  for (const n of nodes) {
    if (!isBlock(n)) {
      run.push(n);
      continue;
    }
    flush();
    const text = blockEl(n as Element, ctx);
    if (text.trim()) parts.push(text);
  }
  flush();
  return parts.join(tight ? "\n" : "\n\n");
}

/**
 * A page's storage as markdown (AFK-10318). `space` is the page's own space,
 * the target of a link that names a page by its title alone.
 */
export function storageMarkdown(storage: string, { space = "" }: { space?: string } = {}): string {
  return block(storageNodes(storage), { space }).replace(/\n{3,}/g, "\n\n").trim();
}

function plainOf(nodes: StorageNode[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind !== "element") out += n.text;
    else if (n.name === "ac:parameter" || n.name === "ac:placeholder" || n.name === "ac:task-status" || n.name === "ac:task-id") continue;
    else if (n.name === "time") out += n.attrs.datetime || plainOf(n.children);
    else if (n.name === "ac:link") out += plainOf(n.children).trim() || firstEl(n, "ri:page")?.attrs["ri:content-title"] || "";
    else if (n.name === "br" || isBlock(n) || n.name === "li" || n.name === "td" || n.name === "th" || n.name === "ac:task") out += ` ${plainOf(n.children)} `;
    else out += plainOf(n.children);
  }
  return out;
}

/** Storage, or a search's excerpt of it, as one plain line: its words, with no markup. */
export function storagePlain(storage: string): string {
  return plainOf(storageNodes(storage)).replace(/\s+/g, " ").trim();
}
