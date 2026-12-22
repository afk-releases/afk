import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { attachmentText, docxText, drawioText, kindOf, pptxText, typeWords, xlsxText, SHEET_ROWS } from "./text";
import { AttachmentRefused, ENTRY_CAP, memoryWords } from "./zip";
import { zipOf } from "./zip-of.fixture";

/**
 * AFK-10338: a wiki attachment read as text, as the worker reads it. The
 * fixtures are the ones the test adapter serves on a copy
 * (`connections/wiki-fixtures/`): a draw.io diagram of two compressed pages,
 * a Word document and an Excel workbook, written by Python's `zipfile` and
 * `zlib` as Office and draw.io write them. The hostile files are made here.
 */

const FIXTURES = path.join(__dirname, "..", "connections", "wiki-fixtures");
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(FIXTURES, name)));

describe("what afk reads as text (criterion 3)", () => {
  it("knows each kind by its name or media type, and refuses every other type by name", () => {
    expect(kindOf("Architecture", "application/vnd.jgraph.mxfile")).toBe("drawio");
    expect(kindOf("design.drawio", "application/octet-stream")).toBe("drawio");
    expect(kindOf("spec.docx", "")).toBe("docx");
    expect(kindOf("budget", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("xlsx");
    expect(kindOf("deck.pptx", "")).toBe("pptx");
    expect(kindOf("deck", "application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe("pptx");
    for (const name of ["notes.doc", "budget.xls", "deck.ppt", "brief.odt"]) expect(kindOf(name, "")).toBeNull();
    for (const name of ["a.txt", "a.csv", "a.md", "a.json", "a.yaml", "a.yml", "a.log"]) expect(kindOf(name, "")).toBe("text");
    expect(kindOf("photo.png", "image/png")).toBeNull();
    expect(kindOf("report.pdf", "application/pdf")).toBe("pdf");
    expect(typeWords("photo.png", "image/png")).toBe("photo.png is a PNG file, which afk can't read as text.");
    expect(typeWords("blob", "image/png")).toBe("blob is a file of type image/png, which afk can't read as text.");
  });

  it("reads a compressed draw.io diagram's shapes and connections, page by page, a connection's own label cell included", () => {
    expect(drawioText(fixture("design.drawio"), "design.drawio")).toBe(
      [
        "## Shape",
        "",
        "Shapes:",
        "- Hub",
        "- Cell agent",
        "- afk-pg",
        "",
        "Connections:",
        "- Hub -> Cell agent (deploys)",
        "- Hub -> afk-pg (reads and writes)",
        "",
        "## Edge",
        "",
        "Shapes:",
        "- Browser",
        "- Door",
        "",
        "Connections:",
        "- Browser -> Door (HTTPS)",
      ].join("\n"),
    );
  });

  it("reads an uncompressed diagram, and a bare model as draw.io's older files hold one", () => {
    const model = '<mxGraphModel><root><mxCell id="a" value="A" vertex="1" parent="1"/><mxCell id="b" value="B" vertex="1" parent="1"/><mxCell id="e" edge="1" source="a" target="b" parent="1"/></root></mxGraphModel>';
    const bytes = (s: string) => new Uint8Array(Buffer.from(s));
    expect(drawioText(bytes(`<mxfile><diagram name="One">${model}</diagram></mxfile>`), "x")).toBe("## One\n\nShapes:\n- A\n- B\n\nConnections:\n- A -> B");
    expect(drawioText(bytes(model), "x")).toContain("## Page 1");
  });

  it("reads a Word document's paragraphs and tables, and leaves out text a tracked change deleted", () => {
    expect(docxText(fixture("design.docx"), "design.docx")).toBe(
      ["Design of the cell", "The hub talks to each cell through its agent.", "", "| Part | Runs in |", "| Hub | afk namespace |", "", "Questions go to the tech lead."].join("\n"),
    );
  });

  it("reads each sheet of a workbook by name, shared and inline strings, a gap kept in place", () => {
    expect(xlsxText(fixture("budget.xlsx"), "budget.xlsx")).toBe(["## Budget", "", "Item | Cost", "Cell nodes |  | 1200", "", "## Notes", "", "Reviewed | TRUE"].join("\n"));
  });

  it("reads 1,000 rows of a sheet and says how many it has", () => {
    const rows = Array.from({ length: SHEET_ROWS + 5 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c></row>`).join("");
    const book = zipOf({
      "xl/workbook.xml": Buffer.from('<workbook><sheets><sheet name="Long" r:id="rId1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      "xl/worksheets/sheet1.xml": Buffer.from(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
    });
    const text = xlsxText(book, "long.xlsx").split("\n");
    expect(text.at(-2)).toBe("1000");
    expect(text.at(-1)).toBe("(afk read the first 1,000 of this sheet's 1,005 rows)");
  });

  it("reads a presentation's slides in their order, each one's notes after it, and a slide with no words as such (AFK-14763)", () => {
    expect(pptxText(fixture("deck.pptx"), "deck.pptx")).toBe(
      [
        "## Slide 1",
        "",
        "Quarterly review",
        "Orders up a fifth on the quarter",
        "",
        "Notes:",
        "",
        "Open with the headline figure.",
        "",
        "## Slide 2",
        "",
        "What shipped",
        "The ordering page",
        "The delivery tracker",
        "",
        "Notes:",
        "",
        "Thank the platform team.",
        "",
        "## Slide 3",
        "",
        "Next quarter",
        "Launch in March",
      ].join("\n"),
    );
    // The list's order is the deck's, whatever the parts are called; a table reads as Word's does, a notes slide's number never.
    const deck = zipOf({
      "ppt/presentation.xml": Buffer.from('<p:presentation><p:sldIdLst><p:sldId id="257" r:id="rId9"/><p:sldId id="256" r:id="rId8"/><p:sldId id="258" r:id="rId7"/></p:sldIdLst></p:presentation>'),
      "ppt/_rels/presentation.xml.rels": Buffer.from('<Relationships><Relationship Id="rId8" Target="slides/slide1.xml"/><Relationship Id="rId9" Target="/ppt/slides/slide2.xml"/><Relationship Id="rId7" Target="slides/slide3.xml"/></Relationships>'),
      "ppt/slides/slide1.xml": Buffer.from('<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second</a:t></a:r><a:br/><a:r><a:t>line</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
      "ppt/slides/slide2.xml": Buffer.from('<p:sld><p:cSld><p:spTree><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Part</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Runs in</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>'),
      "ppt/slides/slide3.xml": Buffer.from("<p:sld><p:cSld><p:spTree/></p:cSld></p:sld>"),
      "ppt/slides/_rels/slide2.xml.rels": Buffer.from('<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>'),
      "ppt/notesSlides/notesSlide2.xml": Buffer.from('<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Say it slowly.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>'),
    });
    expect(pptxText(deck, "x.pptx")).toBe(["## Slide 1", "", "| Part | Runs in |", "", "Notes:", "", "Say it slowly.", "", "## Slide 2", "", "Second", "line", "", "## Slide 3", "", "(no text on this slide)"].join("\n"));
    expect(attachmentText("pptx", deck, "x.pptx")).toBe(pptxText(deck, "x.pptx"));
  });

  it("refuses a zip without a presentation in PowerPoint's words, as Word and Excel refuse one without theirs", () => {
    expect(() => pptxText(fixture("design.docx"), "design.docx")).toThrow("afk couldn't read design.docx: it isn't a PowerPoint presentation.");
  });

  it("reads a text file as UTF-8, its byte order mark dropped", () => {
    expect(attachmentText("text", new Uint8Array(Buffer.from("﻿a,b\n1,2")), "a.csv")).toBe("a,b\n1,2");
    expect(attachmentText("text", fixture("notes.txt"), "notes.txt")).toBe("Release notes\nThe cell agent restarts on a new chart.\n");
  });

  it("gives a file's text whole, however long, so the tool's nextFrom reads on to its end and nothing is cut without a word", () => {
    const long = "a,b\n".repeat(1_500_000);
    expect(attachmentText("text", new Uint8Array(Buffer.from(long)), "big.csv")).toHaveLength(6_000_000);
  });
});

describe("hostile files (criterion 6)", () => {
  it("refuses XML carrying a DTD or an entity declaration, in a diagram and in a zip's part", () => {
    const laughs = '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><mxfile><diagram name="x">&lol2;</diagram></mxfile>';
    const said = "afk stopped reading x: it declares a DTD or an entity, which afk doesn't read.";
    expect(() => drawioText(new Uint8Array(Buffer.from(laughs)), "x")).toThrow(said);
    const doc = zipOf({ "word/document.xml": Buffer.from('<!DOCTYPE w [<!ENTITY e SYSTEM "file:///etc/passwd">]><w:document><w:body><w:p><w:r><w:t>&e;</w:t></w:r></w:p></w:body></w:document>') });
    expect(() => docxText(doc, "x")).toThrow(AttachmentRefused);
    expect(() => docxText(doc, "x")).toThrow(said);
    const deck = zipOf({ "ppt/presentation.xml": Buffer.from('<!DOCTYPE p [<!ENTITY e SYSTEM "file:///etc/passwd">]><p:presentation>&e;</p:presentation>') });
    expect(() => pptxText(deck, "x")).toThrow(said);
    const slide = zipOf({
      "ppt/presentation.xml": Buffer.from('<p:presentation><p:sldIdLst><p:sldId r:id="r1"/></p:sldIdLst></p:presentation>'),
      "ppt/_rels/presentation.xml.rels": Buffer.from('<Relationships><Relationship Id="r1" Target="slides/slide1.xml"/></Relationships>'),
      "ppt/slides/slide1.xml": Buffer.from('<!DOCTYPE s [<!ENTITY lol "lol">]><p:sld>&lol;</p:sld>'),
    });
    expect(() => pptxText(slide, "x")).toThrow(said);
  });

  it("stops a zip bomb at the entry's cap, whatever size its directory states", () => {
    const bomb = Buffer.alloc(ENTRY_CAP + 1024);
    // The directory states a small size, so only the cap on inflating stops it.
    const lying = zipOf({ "word/document.xml": bomb }, { "word/document.xml": 100 });
    expect(() => docxText(lying, "bomb.docx")).toThrow(memoryWords("bomb.docx"));
    // One that states its size is refused before a byte is inflated.
    expect(() => docxText(zipOf({ "word/document.xml": bomb }), "bomb.docx")).toThrow(memoryWords("bomb.docx"));
  });

  it("stops a presentation's slide that passes the entry's cap, and slides that together pass the whole file's (AFK-14763)", () => {
    const head = {
      "ppt/presentation.xml": Buffer.from('<p:presentation><p:sldIdLst><p:sldId r:id="r1"/><p:sldId r:id="r2"/><p:sldId r:id="r3"/></p:sldIdLst></p:presentation>'),
      "ppt/_rels/presentation.xml.rels": Buffer.from('<Relationships><Relationship Id="r1" Target="slides/a.xml"/><Relationship Id="r2" Target="slides/b.xml"/><Relationship Id="r3" Target="slides/c.xml"/></Relationships>'),
    };
    expect(() => pptxText(zipOf({ ...head, "ppt/slides/a.xml": Buffer.alloc(ENTRY_CAP + 1024) }, { "ppt/slides/a.xml": 100 }), "bomb.pptx")).toThrow(memoryWords("bomb.pptx"));
    const part = Buffer.alloc(ENTRY_CAP - 1024);
    expect(() => pptxText(zipOf({ ...head, "ppt/slides/a.xml": part, "ppt/slides/b.xml": part, "ppt/slides/c.xml": part }), "wide.pptx")).toThrow(memoryWords("wide.pptx"));
  });

  it("refuses a Word, Excel or PowerPoint file saved locked with a password, as the OLE file Office saves it in, in a locked PDF's words (AFK-14763)", () => {
    expect(() => docxText(fixture("plan.docx"), "plan.docx")).toThrow("afk couldn't read plan.docx: it is locked with a password.");
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(504).fill(0)]);
    expect(() => xlsxText(ole, "a.xlsx")).toThrow("afk couldn't read a.xlsx: it is locked with a password.");
    expect(() => pptxText(ole, "a.pptx")).toThrow("afk couldn't read a.pptx: it is locked with a password.");
    // Seven of the eight bytes is no OLE file, and reads as the zip it isn't.
    expect(() => docxText(ole.slice(1), "a.docx")).toThrow("afk couldn't read a.docx: it isn't a zip afk can read.");
  });

  it("stops a zip whose entries together pass the whole file's cap", () => {
    const part = Buffer.alloc(ENTRY_CAP - 1024);
    const entries = { "xl/workbook.xml": Buffer.from('<workbook><sheets><sheet name="A" r:id="r1"/><sheet name="B" r:id="r2"/><sheet name="C" r:id="r3"/></sheets></workbook>'), "xl/_rels/workbook.xml.rels": Buffer.from('<Relationships><Relationship Id="r1" Target="a.xml"/><Relationship Id="r2" Target="b.xml"/><Relationship Id="r3" Target="c.xml"/></Relationships>'), "xl/a.xml": part, "xl/b.xml": part, "xl/c.xml": part };
    expect(() => xlsxText(zipOf(entries), "wide.xlsx")).toThrow(memoryWords("wide.xlsx"));
  });

  it("stops a compressed diagram that inflates past its cap", () => {
    const packed = deflateRawSync(Buffer.alloc(ENTRY_CAP + 1024, "a")).toString("base64");
    expect(() => drawioText(new Uint8Array(Buffer.from(`<mxfile><diagram name="p">${packed}</diagram></mxfile>`)), "big.drawio")).toThrow(memoryWords("big.drawio"));
  });

  it("refuses a file that isn't the zip its type says, and an encrypted one", () => {
    expect(() => docxText(new Uint8Array(Buffer.from("not a zip")), "x.docx")).toThrow("afk couldn't read x.docx: it isn't a zip afk can read.");
    const enc = Buffer.from(zipOf({ "word/document.xml": Buffer.from("<w:document/>") }));
    enc.writeUInt16LE(1, enc.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 8);
    expect(() => docxText(new Uint8Array(enc), "x.docx")).toThrow("afk couldn't read x.docx: it is encrypted.");
  });
});
