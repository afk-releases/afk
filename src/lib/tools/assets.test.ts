import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { TEXT_LIMIT } from "./assets";
import { todoDocsTools } from "./docs";
import { docsTools } from "./surfaces";
import { toolContent, type HarnessTool } from "../harness-tool";
import { getAsset, listAssetsFor } from "@/lib/store/bound/assets";
import { createDeck, addSlide } from "@/lib/store/bound/decks";
import { createDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { zipOf } from "../wiki-attachments/zip-of.fixture";

/**
 * The session's two hands on the store: writing a picture into a body, and
 * looking at one somebody else wrote there.
 *
 * `read_asset` is the tool the widened contract exists for, so what is
 * asserted is the block shape rather than a sentence: an image has to arrive
 * as an `image` block or the model is handed prose about a picture instead of
 * the picture.
 */

let n = 0;
const dir = mkdtempSync(path.join(tmpdir(), "afk-assets-"));
const office = (name: string) => readFileSync(path.join(__dirname, "..", "connections", "wiki-fixtures", name));

function tool(tools: HarnessTool[], name: string): HarnessTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found;
}

async function surface() {
  const product = await createProduct(`Assets ${++n}`);
  const todo = await createTodo(product.id, "Show me the layout bug", BY_HUMAN);
  return { tools: await todoDocsTools(product.id, todo.id), product, todo };
}

async function aFile(name: string, contents?: Buffer): Promise<string> {
  const file = path.join(dir, `${++n}-${name}`);
  writeFileSync(
    file,
    contents ??
      (await sharp({
        create: { width: 40, height: 30, channels: 3, background: "red" },
      })
        .png()
        .toBuffer()),
  );
  return file;
}

async function add(tools: HarnessTool[], args: object) {
  return JSON.parse((await tool(tools, "add_asset").run(args as never)) as string);
}

describe("add_asset", () => {
  it("stores against this session's own todo by default, and hands back the markdown", async () => {
    const { tools, todo } = await surface();
    const stored = await add(tools, { path: await aFile("shot.png") });

    expect(stored.reference).toBe(`![${stored.name}](asset:${stored.id})`);
    expect(await getAsset(stored.id)).toMatchObject({ mediaType: "image/png" });
    // Against this session's own todo, which is what makes the reference
    // render in the body it is about to be written into.
    expect((await listAssetsFor({ todoId: todo.id })).map((a) => a.id)).toEqual([stored.id]);
  });

  it("takes a todo by ref, a document by id, and a slide by id", async () => {
    const { tools, product } = await surface();
    const other = await createTodo(product.id, "Another one", BY_HUMAN);
    const doc = await createDoc({ productId: product.id }, "Overview", "prose");
    const deck = await createDeck(product.id);
    const slide = await addSlide(deck.id, { kind: "journey", title: "Table service", line: "changed" });

    const onTodo = await add(tools, { path: await aFile("a.png"), todo_id: other.ref });
    const onDoc = await add(tools, { path: await aFile("b.png"), doc_id: doc.id });
    const onSlide = await add(tools, { path: await aFile("c.png"), slide_id: slide.id });

    expect(await getAsset(onTodo.id)).toBeTruthy();
    expect(await getAsset(onDoc.id)).toBeTruthy();
    expect(await getAsset(onSlide.id)).toBeTruthy();
    expect((await listAssetsFor({ slideId: slide.id })).map((a) => a.id)).toEqual([onSlide.id]);
    expect(onSlide.note).toContain("renders on the stage already");
  });

  it("names the file after the caller when asked, since IMG_4021.PNG reads badly in prose", async () => {
    const { tools } = await surface();
    const stored = await add(tools, {
      path: await aFile("IMG_4021.PNG"),
      name: "the misaligned column",
    });
    expect(stored.reference).toBe(`![the misaligned column](asset:${stored.id})`);
  });

  it("refuses a relative path — it reads the file, so it needs the whole one", async () => {
    const { tools } = await surface();
    await expect(add(tools, { path: "./shot.png" })).rejects.toThrow("not an absolute path");
  });

  it("refuses a file that is not there", async () => {
    const { tools } = await surface();
    await expect(add(tools, { path: path.join(dir, "nope.png") })).rejects.toThrow("cannot read");
  });

  it("refuses both owners at once", async () => {
    const { tools, product } = await surface();
    const doc = await createDoc({ productId: product.id }, "Overview", "prose");
    await expect(
      add(tools, { path: await aFile("c.png"), todo_id: "AFK-1", doc_id: doc.id }),
    ).rejects.toThrow("exactly one");
  });

  /* The store-wide surface has no todo of its own, which is the one place
     naming no owner is a mistake rather than a default. */
  it("refuses neither owner where the surface has no todo", async () => {
    await expect(
      add(docsTools, { path: await aFile("d.png") }),
    ).rejects.toThrow("pass one of todo_id, doc_id or slide_id");
  });

  it("refuses an unsupported type with the sentence a person would see", async () => {
    const { tools } = await surface();
    await expect(
      add(tools, { path: await aFile("clip.mp4", Buffer.from("not really a video")) }),
    ).rejects.toThrow(/^Unsupported file type: \S*clip\.mp4\. Supported types: images \(PNG, JPG, GIF, WebP\), text files, PDFs, and Word, Excel and PowerPoint files \(DOCX, XLSX, PPTX\)\.$/);
  });

  it("stores a Word, Excel or PowerPoint file as it is, and refuses an older Word file (AFK-14763)", async () => {
    const { tools } = await surface();
    const stored = await add(tools, { path: await aFile("budget.xlsx", office("budget.xlsx")) });
    expect((await getAsset(stored.id))!.bytes.equals(office("budget.xlsx"))).toBe(true);
    await expect(add(tools, { path: await aFile("notes.doc", office("notes.doc")) })).rejects.toThrow(/^Unsupported file type: \S*notes\.doc\./);
  });
});

describe("read_asset", () => {
  it("returns an image as an image block, which is what reaches the model as a picture", async () => {
    const { tools } = await surface();
    const stored = await add(tools, { path: await aFile("shot.png") });

    const content = toolContent(await tool(tools, "read_asset").run({ asset_id: stored.id } as never));
    expect(content).toEqual([
      { type: "image", data: expect.any(String), mimeType: "image/png" },
    ]);
    expect(Buffer.from((content[0] as { data: string }).data, "base64").length).toBe(
      (await getAsset(stored.id))!.size,
    );
  });

  it("takes the whole asset: link as well as the bare id", async () => {
    const { tools } = await surface();
    const stored = await add(tools, { path: await aFile("shot.png") });
    const viaLink = toolContent(
      await tool(tools, "read_asset").run({ asset_id: `asset:${stored.id}` } as never),
    );
    expect(viaLink[0].type).toBe("image");
  });

  it("returns a text file as text", async () => {
    const { tools } = await surface();
    const stored = await add(tools, {
      path: await aFile("server.log", Buffer.from("ECONNREFUSED at boot")),
    });
    expect(toolContent(await tool(tools, "read_asset").run({ asset_id: stored.id } as never))).toEqual([
      { type: "text", text: "ECONNREFUSED at boot" },
    ]);
  });

  /* A 32 MB log returned whole does not degrade the turn, it kills it — and a
     truncation the session can see is one it can do something about. */
  it("reads a long text file a part at a time, each cut naming the offset that reads on (AFK-8984)", async () => {
    const { tools } = await surface();
    const size = TEXT_LIMIT + 50_000;
    const body = Buffer.concat([Buffer.alloc(TEXT_LIMIT - 1, "a"), Buffer.from("é"), Buffer.alloc(size - TEXT_LIMIT - 1, "b")]);
    const stored = await add(tools, { path: await aFile("huge.log", body) });
    const read = async (offset?: number) =>
      (toolContent(await tool(tools, "read_asset").run({ asset_id: stored.id, ...(offset === undefined ? {} : { offset }) } as never))[0] as { text: string }).text;
    const first = await read();
    // The cut backs off the two-byte é, so no character is split between the parts.
    expect(first).toMatch(new RegExp(`\\[cut at byte ${(TEXT_LIMIT - 1).toLocaleString("en-GB")} of \\S*huge\\.log's ${body.length.toLocaleString("en-GB")}: read_asset with offset ${TEXT_LIMIT - 1} reads on\\]$`));
    expect(first.startsWith("a".repeat(1000))).toBe(true);
    const rest = await read(TEXT_LIMIT - 1);
    expect(rest.startsWith("éb")).toBe(true);
    expect(rest).not.toContain("[cut at");
    expect(Buffer.byteLength(first.slice(0, first.indexOf("\n\n[cut"))) + Buffer.byteLength(rest)).toBe(body.length);
  });

  it("returns a Word, Excel or PowerPoint file as its text, read in the worker (AFK-14763)", async () => {
    const { tools } = await surface();
    const read = async (name: string) => {
      const stored = await add(tools, { path: await aFile(name, office(name)) });
      return toolContent(await tool(tools, "read_asset").run({ asset_id: stored.id } as never));
    };
    expect(await read("budget.xlsx")).toEqual([{ type: "text", text: "## Budget\n\nItem | Cost\nCell nodes |  | 1200\n\n## Notes\n\nReviewed | TRUE" }]);
    expect(((await read("deck.pptx"))[0] as { text: string }).text).toMatch(/^## Slide 1\n\nQuarterly review/);
    await expect(read("plan.docx")).rejects.toThrow(/afk couldn't read \S*plan\.docx: it is locked with a password\./);
  });

  it("reads a long Office file a part at a time, counted in characters, each cut naming the offset that reads on", async () => {
    const { tools } = await surface();
    const paragraphs = Array.from({ length: 12_000 }, (_, i) => `<w:p><w:r><w:t>paragraph ${i} of the long document</w:t></w:r></w:p>`).join("");
    const long = Buffer.from(zipOf({ "word/document.xml": Buffer.from(`<w:document><w:body>${paragraphs}</w:body></w:document>`) }));
    const stored = await add(tools, { path: await aFile("long.docx", long) });
    const read = async (offset?: number) =>
      (toolContent(await tool(tools, "read_asset").run({ asset_id: stored.id, ...(offset === undefined ? {} : { offset }) } as never))[0] as { text: string }).text;
    const first = await read();
    const cut = /\n\n\[cut at character ([\d,]+) of \S*long\.docx's ([\d,]+): read_asset with offset (\d+) reads on\]$/.exec(first)!;
    expect({ at: cut[1], next: cut[3] }).toEqual({ at: TEXT_LIMIT.toLocaleString("en-GB"), next: String(TEXT_LIMIT) });
    const rest = await read(TEXT_LIMIT);
    expect(rest).not.toContain("[cut at");
    expect(first.slice(0, cut.index).length + rest.length).toBe(Number(cut[2].replace(/,/g, "")));
    expect(rest.endsWith("paragraph 11999 of the long document")).toBe(true);
  });

  it("returns a PDF as an embedded resource carrying its bytes", async () => {
    const { tools } = await surface();
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
    const stored = await add(tools, { path: await aFile("spec.pdf", pdf) });

    const [block] = toolContent(
      await tool(tools, "read_asset").run({ asset_id: stored.id } as never),
    );
    expect(block).toMatchObject({
      type: "resource",
      resource: { mimeType: "application/pdf", blob: pdf.toString("base64") },
    });
  });

  /* Not async: reading is a synchronous store lookup, and wrapping the throw
     in a promise would turn this into a silently passing test. */
  it("says so plainly when the id names nothing", async () => {
    const { tools } = await surface();
    await expect(async () => tool(tools, "read_asset").run({ asset_id: "not-a-real-id" } as never)).rejects.toThrow(
      "no asset not-a-real-id",
    );
  });

  /* The tool's description is the entire nudge — nothing is added to a
     briefing and no read_todo returns image blocks — so it has to say what an
     asset: link is and that reading one hands you the picture. */
  it("describes what an asset: link in a body is", async () => {
    const { tools } = await surface();
    const description = tool(tools, "read_asset").description;
    expect(description).toContain("asset:");
    expect(description.toLowerCase()).toContain("todo body");
  });
});

describe("the surfaces that carry them", () => {
  it.each([
    ["a session on a todo", async () => (await surface()).tools],
    ["the store-wide HTTP surface", () => docsTools],
  ])("%s has both", async (_name, tools) => {
    const names = (await tools()).map((t) => t.name);
    expect(names).toContain("add_asset");
    expect(names).toContain("read_asset");
  });

  /* The widened contract must be invisible to everything that came before it. */
  it("leaves every other tool returning a bare string", async () => {
    const { tools } = await surface();
    const listed = await tool(tools, "list_docs").run({} as never);
    expect(typeof listed).toBe("string");
  });
});
