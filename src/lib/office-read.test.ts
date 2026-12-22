import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OFFICE_MAX_BYTES } from "./attachments";
import { AttachmentUnread, cutWords, OFFICE_CUT, OFFICE_READ_MS, readOfficeUploads, readOrRefusal } from "./office-read";
import { inSlot, SLOTS_BUSY } from "./wiki-attachments/read";
import { zipOf } from "./wiki-attachments/zip-of.fixture";

/**
 * AFK-14763: a message's Word, Excel and PowerPoint files read as text at
 * send, in the wiki tools' worker, under one 6 s bound for the message, each
 * cut at 100,000 characters, and refused in the reader's words.
 */

const fixture = (name: string) => readFileSync(path.join(__dirname, "connections", "wiki-fixtures", name)).toString("base64");
const upload = (name: string, data = fixture(name), mediaType = "") => ({ name, mediaType, data });
/** The routes' answer refusing a send, as its status and body. */
const refusal = async (uploads: ReturnType<typeof upload>[]) => {
  const read = await readOrRefusal(uploads);
  return read instanceof Response ? { status: read.status, ...((await read.json()) as object) } : read;
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a message's Office files (criteria 4, 6 and 8)", () => {
  it("reads each Word, Excel and PowerPoint file's text in, and passes every other file through as it came", async () => {
    const png = { name: "shot.png", mediaType: "image/png", data: "AAA=" };
    const read = await readOfficeUploads([upload("brief.docx"), png, upload("budget.xlsx"), upload("deck.pptx")]);
    expect(read.map((u) => ({ name: u.name, data: u.data, start: u.text?.split("\n")[0] }))).toEqual([
      { name: "brief.docx", data: fixture("brief.docx"), start: "Spring launch brief" },
      { name: "shot.png", data: "AAA=", start: undefined },
      { name: "budget.xlsx", data: fixture("budget.xlsx"), start: "## Budget" },
      { name: "deck.pptx", data: fixture("deck.pptx"), start: "## Slide 1" },
    ]);
    expect(read[0].text).toContain("| Beta closes | 14 February |");
    expect(read[2].text).toContain("Cell nodes |  | 1200");
    expect(read[3].text).toContain("Notes:\n\nOpen with the headline figure.");
  });

  it("knows an Office file by its media type alone, as the sorter does", async () => {
    const [read] = await readOfficeUploads([upload("deck", fixture("deck.pptx"), "application/vnd.openxmlformats-officedocument.presentationml.presentation")]);
    expect(read.text).toContain("## Slide 2");
  });

  it("cuts a file's text at 100,000 characters, with a line saying how many it has", async () => {
    const paragraphs = Array.from({ length: 5_000 }, (_, i) => `<w:p><w:r><w:t>paragraph ${i} of the long document</w:t></w:r></w:p>`).join("");
    const long = Buffer.from(zipOf({ "word/document.xml": Buffer.from(`<w:document><w:body>${paragraphs}</w:body></w:document>`) })).toString("base64");
    const [read] = await readOfficeUploads([upload("long.docx", long)]);
    const lines = read.text!.split("\n\n");
    const said = /^\[afk read the first 100,000 of long\.docx's ([\d,]+) characters\]$/.exec(lines.at(-1)!);
    expect({ cut: read.text!.length - lines.at(-1)!.length - 2, said: said !== null, past: Number(said?.[1].replace(/,/g, "")) > OFFICE_CUT }).toEqual({ cut: OFFICE_CUT, said: true, past: true });
    expect(cutWords("long.docx", 120_512)).toBe("[afk read the first 100,000 of long.docx's 120,512 characters]");
  });

  it("refuses a file locked with a password, and one missing its kind's part, in the reader's words, as the routes answer them", async () => {
    await expect(readOfficeUploads([upload("brief.docx"), upload("plan.docx")])).rejects.toThrow(new AttachmentUnread("afk couldn't read plan.docx: it is locked with a password."));
    expect(await refusal([upload("deck.pptx", fixture("brief.docx"))])).toEqual({ status: 422, error: "afk couldn't read deck.pptx: it isn't a PowerPoint presentation." });
    expect(await refusal([upload("x.xlsx", Buffer.from("not a zip").toString("base64"))])).toEqual({ status: 422, error: "afk couldn't read x.xlsx: it isn't a zip afk can read." });
  });

  it("refuses a file past the cap before reading it, in the size words", async () => {
    const big = Buffer.alloc(OFFICE_MAX_BYTES + 1).toString("base64");
    expect(await refusal([upload("huge.pptx", big)])).toEqual({ status: 422, error: "huge.pptx is 32.1 MB, more than the 32 MB afk reads." });
  });

  it("ends a read past the message's bound in words naming the bound, whatever was left of it", async () => {
    expect(OFFICE_READ_MS).toBe(6_000);
    vi.stubEnv("AFK_OFFICE_READ_MS", "1");
    expect(await refusal([upload("deck.pptx")])).toEqual({ status: 422, error: "afk stopped reading deck.pptx after 0.001 s." });
  });

  it("waits for a slot within the bound, and refuses in the slots' words past it", async () => {
    vi.stubEnv("AFK_OFFICE_READ_MS", "200");
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    const both = [inSlot(() => held), inSlot(() => held)];
    try {
      expect(await refusal([upload("deck.pptx")])).toEqual({ status: 422, error: SLOTS_BUSY });
    } finally {
      free();
      await Promise.all(both);
    }
  });
});
