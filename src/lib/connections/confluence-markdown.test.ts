// @vitest-environment jsdom
import type { Nodes, Parents, PhrasingContent, Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { ESCAPES, diagramAlt, diagramFile, markdownStorage, markdownTree, storageHtml } from "./confluence-markdown";
import { storageMarkdown } from "./confluence-storage";

/**
 * AFK-14484. An artefact's markdown as Confluence's storage format, and that
 * storage drawn as HTML for the share page. Numbers in brackets are the
 * todo's acceptance criteria.
 */

/** Whether storage is well-formed XML with the `ac:` and `ri:` prefixes declared: jsdom reports a fault as a `parsererror` element, never a throw. */
function wellFormed(storage: string): boolean {
  const doc = new DOMParser().parseFromString(
    `<root xmlns:ac="http://atlassian.com/content" xmlns:ri="http://atlassian.com/resource/identifier">${storage}</root>`,
    "application/xml",
  );
  return doc.getElementsByTagName("parsererror").length === 0;
}

/** The converter's storage, held well-formed wherever a test makes one (5). */
function storage(markdown: string): string {
  const out = markdownStorage(markdown);
  expect(wellFormed(out), out).toBe(true);
  return out;
}

const imageUrl = (file: string) => `https://design.example/artefact-images/${file}`;
const html = (s: string) => storageHtml(s, { imageUrl });

/** What the HTML half may emit: each element, and the attributes it may carry. */
const ALLOWLIST: Record<string, string[]> = {
  ...Object.fromEntries(["h1", "h2", "h3", "h4", "h5", "h6", "p", "em", "strong", "code", "ul", "li", "table", "thead", "tbody", "tr", "th", "td", "blockquote", "hr", "br", "pre"].map((n) => [n, []])),
  a: ["href"],
  ol: ["start"],
  img: ["src", "alt"],
};

/** Each element and attribute an HTML body holds outside the allowlist, read by a browser's own parser. */
function outsideAllowlist(body: string): string[] {
  const doc = new DOMParser().parseFromString(`<body>${body}</body>`, "text/html");
  const found: string[] = [];
  for (const el of doc.body.querySelectorAll("*")) {
    const name = el.tagName.toLowerCase();
    if (!ALLOWLIST[name]) found.push(name);
    for (const attr of el.getAttributeNames()) if (!ALLOWLIST[name]?.includes(attr)) found.push(`${name}[${attr}]`);
  }
  return found;
}

describe("an artefact's markdown as storage (1)", () => {
  it("writes headings, paragraphs, emphasis and inline code as their elements", () => {
    expect(storage("## Plan\n\nIt *is* **so** `x`.")).toBe("<h2>Plan</h2><p>It <em>is</em> <strong>so</strong> <code>x</code>.</p>");
  });

  it("writes an http(s) link as an anchor", () => {
    expect(storage("[a](https://e.example/x) [b](http://e.example)")).toBe('<p><a href="https://e.example/x">a</a> <a href="http://e.example">b</a></p>');
  });

  it("writes nested lists, a table, a blockquote and a rule", () => {
    expect(storage("- a\n  - b\n    1. c\n\n3. d\n\n| h | i |\n|---|---|\n| 1 | 2 |\n\n> q\n\n---")).toBe(
      '<ul><li><p>a</p><ul><li><p>b</p><ol><li><p>c</p></li></ol></li></ul></li></ul><ol start="3"><li><p>d</p></li></ol>' +
        "<table><tbody><tr><th>h</th><th>i</th></tr><tr><td>1</td><td>2</td></tr></tbody></table>" +
        "<blockquote><p>q</p></blockquote><hr />",
    );
  });

  it("writes a fenced block as the code macro with its language, and one with none without it", () => {
    expect(storage("```ts\nconst a = 1;\n```\n\n```\nplain\n```")).toBe(
      '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">ts</ac:parameter><ac:plain-text-body><![CDATA[const a = 1;]]></ac:plain-text-body></ac:structured-macro>' +
        '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[plain]]></ac:plain-text-body></ac:structured-macro>',
    );
  });

  it("writes a mermaid fence as the image of an attachment named for the fence's hash", () => {
    const source = "graph TD\nA-->B";
    expect(diagramFile(source)).toMatch(/^[0-9a-f]{64}\.png$/);
    expect(storage("```mermaid\ngraph TD\nA-->B\n```")).toBe(`<p><ac:image ac:alt="Diagram 1"><ri:attachment ri:filename="${diagramFile(source)}" /></ac:image></p>`);
  });
});

describe("everything else as escaped text (2, 6)", () => {
  it("escapes &, < and > in text, and ]]> in text stays well-formed", () => {
    expect(storage("a & b < c > d ]]> e")).toBe("<p>a &amp; b &lt; c &gt; d ]]&gt; e</p>");
  });

  it("escapes quotes and the rest in an attribute", () => {
    expect(storage('[x](https://e.example/?a=1&b="<2>")')).toBe('<p><a href="https://e.example/?a=1&amp;b=&quot;&lt;2&gt;&quot;">x</a></p>');
  });

  it("splits ]]> inside a fenced block so the CDATA section holds it", () => {
    const out = storage("```\nend ]]> here\n```");
    expect(out).toContain("<![CDATA[end ]]]]><![CDATA[> here]]>");
    expect(storageMarkdown(out)).toBe("```\nend ]]> here\n```");
  });

  it("keeps a | in a table cell as its words", () => {
    expect(storage("| a \\| b |\n|---|\n| c |")).toBe("<table><tbody><tr><th>a | b</th></tr><tr><td>c</td></tr></tbody></table>");
  });

  it("writes <script> and an ac: macro in raw HTML as their words", () => {
    expect(storage("Hi <script>alert(1)</script>")).toBe("<p>Hi &lt;script&gt;alert(1)&lt;/script&gt;</p>");
    expect(storage('<ac:structured-macro ac:name="html"><ac:plain-text-body>x</ac:plain-text-body></ac:structured-macro>')).toBe(
      // `<ac:plain-text-body>` reads as an autolink whose scheme is `ac:`, so it is a link that isn't http(s), and its words alone.
      '<p>&lt;ac:structured-macro ac:name="html"&gt;ac:plain-text-bodyx&lt;/ac:plain-text-body&gt;&lt;/ac:structured-macro&gt;</p>',
    );
  });

  it("writes a markdown image as its words, so no outside URL is fetched", () => {
    expect(storage("See ![x](https://e.example/a.png).")).toBe("<p>See ![x](https://e.example/a.png).</p>");
  });

  it("writes a link that isn't http(s) as its words alone", () => {
    expect(storage("[click](javascript:alert(1)) [mail](mailto:a@e.example) [rel](../x.md)")).toBe("<p>click mail rel</p>");
  });

  it("writes footnotes, strikethrough and a task box as their words", () => {
    expect(storage("Note[^1] ~~old~~.\n\n- [x] done\n\n[^1]: The note.")).toBe("<p>Note[^1] ~~old~~.</p><ul><li><p>[x] done</p></li></ul><p>[^1]: The note.</p>");
  });

  it("drops what XML 1.0 forbids from text, an attribute and a fenced block", () => {
    const out = storage("a\u0001b￾\n\n[l\u0002](https://e.example/)\n\n```\nc\u0004\ud800d\n```\n\n```mermaid\naccTitle: e\u0005f\n```");
    expect(out).toBe(
      '<p>ab</p><p><a href="https://e.example/">l</a></p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[cd]]></ac:plain-text-body></ac:structured-macro>' +
        `<p><ac:image ac:alt="ef"><ri:attachment ri:filename="${diagramFile("accTitle: e\u0005f")}" /></ac:image></p>`,
    );
  });
});

describe("each diagram's text alternative (3)", () => {
  it("reads accTitle and accDescr in its one-line and block forms, else numbers it over the mermaid fences", () => {
    expect(diagramAlt("graph TD\n  accTitle: Flow\n  accDescr: A to B\n  A-->B", 1)).toBe("Flow — A to B");
    expect(diagramAlt("graph TD\naccDescr {\n  From A\n  to B\n}\nA-->B", 1)).toBe("From A to B");
    expect(diagramAlt("graph TD\naccTitle: Only a title", 1)).toBe("Only a title");
    expect(diagramAlt("graph TD\nA-->B", 4)).toBe("Diagram 4");
  });

  it("carries it as ac:alt in storage, escaped, and as alt in the HTML half", () => {
    const md = '```ts\nx\n```\n\n```mermaid\ngraph TD\nA-->B\n```\n\n```mermaid\ngraph TD\naccTitle: "Q" & <A>\nA-->B\n```';
    const out = storage(md);
    expect([...out.matchAll(/ac:alt="([^"]*)"/g)].map((m) => m[1])).toEqual(["Diagram 1", "&quot;Q&quot; &amp; &lt;A&gt;"]);
    const drawn = new DOMParser().parseFromString(html(out), "text/html");
    expect([...drawn.querySelectorAll("img")].map((i) => i.alt)).toEqual(["Diagram 1", '"Q" & <A>']);
  });
});

describe("storage drawn as HTML for the share page (4, 6)", () => {
  it("draws the code macro as pre and an attachment as an img at the caller's URL", () => {
    const out = storage("```sh\na < b ]]> c\n```\n\n```mermaid\ngraph TD\nA-->B\n```");
    const file = diagramFile("graph TD\nA-->B");
    expect(html(out)).toBe(`<pre><code>a &lt; b ]]&gt; c</code></pre><p><img src="https://design.example/artefact-images/${file}" alt="Diagram 1"></p>`);
  });

  it("draws a line break and a rule as void elements", () => {
    expect(html(storage("a  \nb\n\n---"))).toBe("<p>a<br>b</p><hr>");
  });

  it("escapes the caller's URL and draws an image it can't serve as its alt", () => {
    const out = storage("```mermaid\ngraph TD\nA-->B\n```");
    expect(storageHtml(out, { imageUrl: () => '/x?a=1&b="2"' })).toBe('<p><img src="/x?a=1&amp;b=&quot;2&quot;" alt="Diagram 1"></p>');
    expect(storageHtml(out, { imageUrl: () => null })).toBe("<p>Diagram 1</p>");
  });

  it("escapes every text again, so escaped markup in storage is never read as HTML", () => {
    expect(html(storage("a & <script>alert(1)</script> > b"))).toBe("<p>a &amp; &lt;script&gt;alert(1)&lt;/script&gt; &gt; b</p>");
  });

  it("emits nothing outside its allowlist from storage it was never sent by the converter", () => {
    const hostile =
      '<p style="x" onclick="y">a<script>alert(1)</script><img src="https://e.example/a.png" onerror="z" /></p>' +
      '<a href="javascript:alert(1)">j</a><a href="https://e.example" target="_blank">k</a><ol start="2&quot; onclick=&quot;x"><li>i</li></ol>' +
      '<ac:structured-macro ac:name="html"><ac:plain-text-body><![CDATA[<iframe src="https://e.example"></iframe>]]></ac:plain-text-body></ac:structured-macro>' +
      '<ac:image><ri:url ri:value="https://e.example/b.png" /></ac:image><iframe src="https://e.example"></iframe><div><span>s</span></div>';
    const out = html(hostile);
    expect(outsideAllowlist(out)).toEqual([]);
    expect(out).toBe('<p>aalert(1)</p>j<a href="https://e.example">k</a><ol><li>i</li></ol>&lt;iframe src="https://e.example"&gt;&lt;/iframe&gt;s');
  });

  it("emits nothing outside its allowlist for the corpus", () => {
    expect(outsideAllowlist(html(storage(CORPUS)))).toEqual([]);
  });
});

/** Every construct the list names, the escapes the criteria name, and one artefact as a client would get it. */
const CORPUS = `# Design & <review>

An artefact with *emphasis*, **strong**, \`code\`, [a link](https://e.example/?a=1&b="2"), [a script](javascript:alert(1)) and ![x](https://e.example/a.png) <script>alert(1)</script>.

<ac:structured-macro ac:name="html"><ac:plain-text-body>x</ac:plain-text-body></ac:structured-macro>

1. First
   - nested
     - deeper
2. Second

| Part | Holds |
|---|---|
| a \\| b | 1 & 2 |

> A quote.

---

\`\`\`ts
const end = "]]>";
\`\`\`

\`\`\`mermaid
graph TD
  accTitle: The "flow"
  A-->B
\`\`\`

\`\`\`mermaid
sequenceDiagram
  accDescr {
    Who asks whom
  }
  A->>B: ask
\`\`\`
`;

describe("the whole corpus (5, 6)", () => {
  it("is well-formed storage holding only the listed elements", () => {
    const out = storage(CORPUS);
    const tags = new Set([...out.matchAll(/<([a-z][\w:-]*)/g)].map((m) => m[1]));
    expect([...tags].sort()).toEqual(["a", "ac:image", "ac:parameter", "ac:plain-text-body", "ac:structured-macro", "blockquote", "code", "em", "h1", "hr", "li", "ol", "p", "ri:attachment", "strong", "table", "tbody", "td", "th", "tr", "ul"]);
    expect([...out.matchAll(/<ac:structured-macro ac:name="([^"]*)"/g)].map((m) => m[1])).toEqual(["code"]);
  });

  it("is told apart from malformed storage by the same check", () => {
    expect(wellFormed("<p>a & b</p>")).toBe(false);
    expect(wellFormed("<p>a ]]> b</p>")).toBe(false);
    expect(wellFormed('<p><ac:image ac:alt="a"b"></ac:image></p>')).toBe(false);
    expect(wellFormed("<p>a\u0001b</p>")).toBe(false);
    expect(wellFormed("<p>a &amp; b</p>")).toBe(true);
  });
});

const stringify = (tree: Root) => unified().use(remarkStringify).use(remarkGfm).stringify(tree);

/** The defined form's two swaps on the input: a mermaid fence as `[image: <hash>.png]`, a link that isn't http(s) as its words. */
function swapped(node: Nodes): Nodes[] {
  if (node.type === "code" && node.lang === "mermaid") return [{ type: "paragraph", children: [{ type: "text", value: `[image: ${diagramFile(node.value)}]` }] }];
  if (node.type === "link" && !/^https?:\/\//i.test(node.url)) return node.children.flatMap(swapped);
  if ("children" in node) (node as Parents).children = node.children.flatMap(swapped) as RootContent[];
  return [node];
}

/**
 * The folds the round trip makes beyond the two swaps, each because
 * storageMarkdown reads storage that way: a line break, soft or hard, as a
 * space, and a run of whitespace in text or raw HTML as one (it collapses
 * text and reads `<br>` as a new line); a phrasing run trimmed at its ends
 * (it trims each line); a fenced block's leading blank lines and trailing
 * whitespace dropped and its meta with them (it writes the body and the
 * language alone); a list and its items tight (it joins items by one line);
 * a table's alignment dropped (storage keeps none).
 */
function folded(node: Nodes): void {
  delete node.position;
  if (node.type === "code") Object.assign(node, { value: node.value.replace(/^\n+|\s+$/g, ""), meta: null });
  if (node.type === "html") node.value = node.value.replace(/\s+/g, " ");
  if (node.type === "list" || node.type === "listItem") node.spread = false;
  if (node.type === "table") node.align = null;
  if (!("children" in node)) return;
  if (node.children.some((c) => c.type === "text" || c.type === "break")) node.children = phrasing(node.children as PhrasingContent[]) as typeof node.children;
  node.children.forEach(folded);
}

/** A phrasing run with each break as a space, neighbouring text as one, its whitespace collapsed and its ends trimmed. */
function phrasing(children: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const c of children.map((c): PhrasingContent => (c.type === "break" ? { type: "text", value: " " } : c))) {
    const last = out[out.length - 1];
    if (c.type === "text" && last?.type === "text") last.value += c.value;
    else out.push(c.type === "text" ? { ...c } : c);
  }
  return trimmed(out.map((c) => (c.type === "text" ? { ...c, value: c.value.replace(/\s+/g, " ") } : c)));
}

function trimmed(run: PhrasingContent[]): PhrasingContent[] {
  const [first, end] = [run[0], run[run.length - 1]];
  if (first?.type === "text") first.value = first.value.trimStart();
  if (end?.type === "text") end.value = end.value.trimEnd();
  return run.filter((c) => c.type !== "text" || c.value);
}

/** Markdown in the defined form: as remark normalises it, folded; `swap` makes the two swaps first. */
function normalised(markdown: string, swap: boolean): string {
  const tree = markdownTree(markdown);
  if (swap) swapped(tree);
  folded(tree);
  return stringify(tree);
}

describe("the round trip through storageMarkdown (7)", () => {
  const cases: Record<string, string> = {
    "the corpus less what reads as markup when written back": `# Design

An artefact with *emphasis*, **strong**, \`code\`, [a link](https://e.example/a) and [a page](../other.md).

1. First
   - nested
     - deeper
2. Second

| Part | Holds |
|---|:-:|
| a \\| b | 1 & 2 |

> A quote
> over two lines.

---

\`\`\`ts title="x"

const end = "]]>";
\`\`\`

\`\`\`mermaid
graph TD
  accTitle: Flow
  A-->B
\`\`\`

Line one
line two.
`,
    "raw HTML, an image and footnotes": 'Hi <b>there</b> and ![x](https://e.example/a.png) with a note[^1].\n\n<div class="x">\n  block\n</div>\n\n[^1]: The note.',
    "a loose list and a task list": "- one\n\n- two\n\nThen:\n\n* [x] done\n* [ ] not yet",
  };

  for (const [name, md] of Object.entries(cases)) {
    it(`equals the defined form for ${name}`, () => {
      expect(normalised(storageMarkdown(storage(md)), false)).toBe(normalised(md, true));
    });
  }

  it("is no snapshot: a converter that dropped a swap's image would differ", () => {
    const md = "```mermaid\ngraph TD\nA-->B\n```";
    expect(normalised(storageMarkdown(storage(md).replace(/<ac:image.*<\/ac:image>/, "")), false)).not.toBe(normalised(md, true));
  });
});

/** Checks the mutation test runs, each true where it holds; storage's read the converter, HTML's hand-written storage. */
const STORAGE_CHECKS: Record<string, () => boolean> = {
  "text &": () => markdownStorage("a & b") === "<p>a &amp; b</p>",
  "text <": () => markdownStorage("a < b") === "<p>a &lt; b</p>",
  "text >": () => wellFormed(markdownStorage("a ]]> b")),
  "attribute &": () => wellFormed(markdownStorage("[x](https://e.example/?a&b)")),
  "attribute <": () => wellFormed(markdownStorage("```mermaid\naccTitle: <a>\n```")),
  "attribute >": () => markdownStorage("```mermaid\naccTitle: a>b\n```").includes('ac:alt="a&gt;b"'),
  'attribute "': () => wellFormed(markdownStorage('```mermaid\naccTitle: a"b\n```')),
  "cdata ]]>": () => wellFormed(markdownStorage("```\na ]]> b\n```")),
  forbidden: () => wellFormed(markdownStorage("a\u0001b")),
};

const HTML_CHECKS: Record<string, () => boolean> = {
  "text &": () => html("<p>a &amp;lt;b&amp;gt;</p>") === "<p>a &amp;lt;b&amp;gt;</p>",
  "text <": () => html("<p>&lt;script&gt;</p>") === "<p>&lt;script&gt;</p>",
  "text >": () => html("<p>a &gt; b</p>") === "<p>a &gt; b</p>",
  "attribute &": () => html('<p><a href="https://e.example/?a=1&amp;lt=2">x</a></p>') === '<p><a href="https://e.example/?a=1&amp;lt=2">x</a></p>',
  "attribute <": () => html('<p><ac:image ac:alt="&lt;b&gt;"><ri:attachment ri:filename="f.png" /></ac:image></p>').includes('alt="&lt;b&gt;"'),
  "attribute >": () => html('<p><ac:image ac:alt="a&gt;b"><ri:attachment ri:filename="f.png" /></ac:image></p>').includes('alt="a&gt;b"'),
  'attribute "': () => outsideAllowlist(html('<p><ac:image ac:alt="&quot; onerror=&quot;x"><ri:attachment ri:filename="f.png" /></ac:image></p>')).length === 0,
  "cdata ]]>": () => true,
  forbidden: () => !html("<p>a\u0001b</p>").includes("\u0001"),
};

/** Each escape point, as a way to drop it and a way to put it back. */
function escapePoints(): { name: string; drop: () => () => void }[] {
  const points: { name: string; drop: () => () => void }[] = [];
  for (const where of ["text", "attribute", "cdata"] as const) {
    for (const key of Object.keys(ESCAPES[where])) {
      points.push({
        name: `${where} ${key}`,
        drop: () => {
          const kept = ESCAPES[where][key];
          delete ESCAPES[where][key];
          return () => void (ESCAPES[where][key] = kept);
        },
      });
    }
  }
  points.push({
    name: "forbidden",
    drop: () => {
      const kept = ESCAPES.forbidden;
      ESCAPES.forbidden = /(?!)/g;
      return () => void (ESCAPES.forbidden = kept);
    },
  });
  return points;
}

describe("a mutation that drops any one escape (8)", () => {
  it("names a check for every escape point, and every check holds with all of them", () => {
    const names = escapePoints().map((p) => p.name);
    expect(names).toEqual(Object.keys(STORAGE_CHECKS));
    expect(names).toEqual(Object.keys(HTML_CHECKS));
    for (const [name, check] of [...Object.entries(STORAGE_CHECKS), ...Object.entries(HTML_CHECKS)]) expect(check(), name).toBe(true);
  });

  for (const point of escapePoints()) {
    it(`fails the suite once ${point.name} is dropped`, () => {
      const putBack = point.drop();
      try {
        expect(STORAGE_CHECKS[point.name](), "the storage half").toBe(false);
        if (point.name !== "cdata ]]>") expect(HTML_CHECKS[point.name](), "the HTML half").toBe(false);
      } finally {
        putBack();
      }
    });
  }
});
