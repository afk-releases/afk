import { describe, expect, it } from "vitest";
import { decodeEntities, storageMarkdown, storageNodes, storagePlain } from "./confluence-storage";

/**
 * AFK-10318. A Confluence page's storage read for a session: as markdown for
 * `read_wiki_page`, and as one plain line for `search_wiki`'s excerpts, on
 * storage like the samples that lost their code, links, dates and tables
 * when every tag was deleted by one regex.
 */

const md = (storage: string) => storageMarkdown(storage, { space: "OPS" });

describe("a page's storage as markdown", () => {
  it("writes a code macro's body as a fenced block naming its language, with none of its parameters in the text (1)", () => {
    const storage =
      '<p>Run this:</p><ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">bash</ac:parameter><ac:parameter ac:name="title">Plan</ac:parameter><ac:plain-text-body><![CDATA[terraform plan -out tf.plan]]></ac:plain-text-body></ac:structured-macro><p>then apply.</p>';
    expect(md(storage)).toBe("Run this:\n\n```bash\nterraform plan -out tf.plan\n```\n\nthen apply.");
  });

  it("keeps a CDATA body whole, `>`, `<` and blank lines included (1)", () => {
    const storage =
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[if a > b then x\n\n<b>&amp;</b>]]></ac:plain-text-body></ac:structured-macro><ac:structured-macro ac:name="noformat"><ac:plain-text-body><![CDATA[``` inside ```]]></ac:plain-text-body></ac:structured-macro>';
    expect(md(storage)).toBe("```\nif a > b then x\n\n<b>&amp;</b>\n```\n\n````\n``` inside ```\n````");
  });

  it("gives a link to another page its label and a target read_wiki_page follows (2)", () => {
    const storage =
      '<p>See <ac:link><ri:page ri:content-title="Release runbook" ri:space-key="REL" /></ac:link> and <ac:link><ri:page ri:content-title="Rollback" /><ac:plain-text-link-body><![CDATA[how to roll back]]></ac:plain-text-link-body></ac:link>, or <ac:link><ri:page ri:content-title="Keys" /><ac:link-body><strong>keys</strong></ac:link-body></ac:link>.</p>';
    expect(md(storage)).toBe("See [Release runbook](<confluence:REL/Release runbook>) and [how to roll back](<confluence:OPS/Rollback>), or [**keys**](<confluence:OPS/Keys>).");
  });

  it("keeps a page's id from an <a href> into Confluence, and any other link as it is (2)", () => {
    const storage =
      '<p><a href="https://acme.atlassian.net/wiki/spaces/OPS/pages/12345/Rollback">Rollback</a>, <a href="/wiki/pages/viewpage.action?pageId=678">old</a> and <a href="https://docs.acme.localhost/x?a=1&amp;b=2">docs</a>.</p>';
    expect(md(storage)).toBe("[Rollback](<confluence:12345>), [old](<confluence:678>) and [docs](<https://docs.acme.localhost/x?a=1&b=2>).");
  });

  it("writes every link's destination so it parses: a title with a space or parentheses, a URL with a space, and brackets in a label (2)", () => {
    const storage =
      '<p><ac:link><ri:page ri:content-title="Release runbook (v2)" /><ac:plain-text-link-body><![CDATA[the [old] runbook]]></ac:plain-text-link-body></ac:link> and <a href="https://docs.acme.localhost/a b>c">ext</a></p>';
    expect(md(storage)).toBe("[the \\[old\\] runbook](<confluence:OPS/Release runbook (v2)>) and [ext](<https://docs.acme.localhost/a b\\>c>)");
  });

  it("escapes a backslash in a label, so a label ending in one can't escape its closing bracket (AFK-10334)", () => {
    const storage = '<p><a href="https://docs.acme.localhost/tmp">C:\\temp\\</a> then <ac:link><ri:page ri:content-title="Paths" /><ac:plain-text-link-body><![CDATA[a\\]]]></ac:plain-text-link-body></ac:link></p>';
    expect(md(storage)).toBe("[C:\\\\temp\\\\](<https://docs.acme.localhost/tmp>) then [a\\\\\\]](<confluence:OPS/Paths>)");
  });

  it("reads a stray `<` with no tag after it as text", () => {
    expect(md("<p>a < b</p> and c <d")).toBe("a < b\n\nand c <d");
    expect(md("x < y")).toBe("x < y");
  });

  it("names an attachment, a person and an anchor that a link points at (2)", () => {
    const storage =
      '<p><ac:link><ri:attachment ri:filename="plan.pdf" /></ac:link> <ac:link><ri:user ri:account-id="5b1" /></ac:link> <ac:link ac:anchor="steps"><ac:plain-text-link-body><![CDATA[Steps]]></ac:plain-text-link-body></ac:link></p>';
    expect(md(storage)).toBe("[attachment: plan.pdf] [user: 5b1] [Steps](<#steps>)");
  });

  it("writes a <time> as its date (3)", () => {
    expect(md('<p>Decided on <time datetime="2026-03-14" /> by the board.</p>')).toBe("Decided on 2026-03-14 by the board.");
  });

  it("decodes every HTML named and numeric entity, a no-break space read as a space, and leaves an unknown one as written (3)", () => {
    expect(md("<p>It&rsquo;s &ndash; &hellip; &pound;5&#160;&#x2019; &lt;b&gt; &amp;amp; &notanentity;</p>")).toBe("It’s – … £5 ’ <b> &amp; &notanentity;");
    expect(decodeEntities("&Aring;&#65;&#x1F600;&#0;")).toBe("ÅA😀�");
  });

  it("keeps headings, numbered and bulleted lists, and nested lists, as markdown (4)", () => {
    const storage =
      "<h1>Release</h1><h3>Before</h3><ol><li>Freeze</li><li><p>Tag</p><ul><li>main</li><li>deploy</li></ul></li></ol><ul>\n  <li>One</li>\n  <li>Two</li>\n</ul>";
    expect(md(storage)).toBe("# Release\n\n### Before\n\n1. Freeze\n2. Tag\n   - main\n   - deploy\n\n- One\n- Two");
  });

  it("keeps a table's rows and cells (4)", () => {
    const storage =
      "<table><tbody><tr><th>Env</th><th>Owner</th></tr><tr><td>prd</td><td><p>Platform</p><p>a | b</p></td></tr><tr><td>stg</td></tr></tbody></table>";
    expect(md(storage)).toBe("| Env | Owner |\n| --- | --- |\n| prd | Platform <br> a \\| b |\n| stg |  |");
  });

  it("reads a status macro as its title and colour, and each task as done or not (5)", () => {
    const storage =
      '<p><ac:structured-macro ac:name="status"><ac:parameter ac:name="title">APPROVED</ac:parameter><ac:parameter ac:name="colour">Green</ac:parameter></ac:structured-macro></p><ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Rotate keys</ac:task-body></ac:task><ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Book DR test</ac:task-body></ac:task></ac:task-list>';
    expect(md(storage)).toBe("[STATUS: APPROVED (Green)]\n\n- [x] Rotate keys\n- [ ] Book DR test");
  });

  it("names an image, a draw.io diagram and any other macro where it stands, and quotes a callout (6)", () => {
    const storage =
      '<p><ac:image ac:height="250"><ri:attachment ri:filename="arch.png" /></ac:image></p><ac:structured-macro ac:name="drawio"><ac:parameter ac:name="diagramName">network</ac:parameter><ac:parameter ac:name="width" /></ac:structured-macro><p><ac:structured-macro ac:name="toc" /></p><ac:structured-macro ac:name="warning"><ac:rich-text-body><p>Never on Fridays.</p></ac:rich-text-body></ac:structured-macro><ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">Details</ac:parameter><ac:rich-text-body><p>More.</p></ac:rich-text-body></ac:structured-macro>';
    expect(md(storage)).toBe("[image: arch.png]\n\n[macro drawio: diagramName=network]\n\n[macro toc]\n\n> **WARNING:** Never on Fridays.\n\n**Details**\n\nMore.");
  });

  it("marks inline emphasis and code, and drops an editor's placeholder", () => {
    expect(md("<p>A <strong>bold</strong> and <em>quiet</em> <code>kubectl get</code> word<ac:placeholder>Type here</ac:placeholder>.</p>")).toBe("A **bold** and *quiet* `kubectl get` word.");
  });

  it("reads afk's own paragraphs and line breaks back as written", () => {
    expect(md("<p>One line<br />and the next</p><p>A new paragraph</p>")).toBe("One line\nand the next\n\nA new paragraph");
  });

  it("tolerates storage left open or closed twice", () => {
    expect(md("<p>Open <b>bold</p></b><p>Next")).toBe("Open **bold**\n\nNext");
  });
});

describe("a search's excerpt as plain text (7)", () => {
  it("keeps the words of every sample with no markup", () => {
    const storage =
      '<h2>Run</h2><p>See <ac:link><ri:page ri:content-title="Rollback" /></ac:link> on <time datetime="2026-03-14" />.</p><ac:structured-macro ac:name="code"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[make release]]></ac:plain-text-body></ac:structured-macro><table><tr><td>Env</td><td>Owner</td></tr></table><p>It&rsquo;s <b>done</b></p>';
    expect(storagePlain(storage)).toBe("Run See Rollback on 2026-03-14. make release Env Owner It’s done");
    expect(storagePlain('<ac:task-list><ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Page the on-call</ac:task-body></ac:task><ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>Revert</ac:task-body></ac:task></ac:task-list>')).toBe("Page the on-call Revert");
  });
});

describe("the tokenizer", () => {
  it("is exported as a tree of elements, text and CDATA, its attributes decoded", () => {
    expect(storageNodes('<p a="x &amp; y">t<![CDATA[c]]><br/></p>')).toEqual([
      { kind: "element", name: "p", attrs: { a: "x & y" }, children: [{ kind: "text", text: "t" }, { kind: "cdata", text: "c" }, { kind: "element", name: "br", attrs: {}, children: [] }] },
    ]);
  });
});
