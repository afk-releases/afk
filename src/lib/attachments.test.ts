import { describe, expect, it } from "vitest";
import {
  attachmentBlock,
  classifyAttachment,
  officeSizeRefusal,
  OFFICE_MAX_BYTES,
  parseAttachments,
  unsupportedTypesMessage,
} from "./attachments";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("classifyAttachment", () => {
  it("takes the four image types the API takes, and no others", () => {
    for (const t of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(classifyAttachment(t, "shot.png")).toBe("image");
    }
    // Not one of the four, and `.svg` is in the text list — so it goes as text.
    expect(classifyAttachment("image/svg+xml", "logo.svg")).toBe("text");
    expect(classifyAttachment("image/bmp", "old.bmp")).toBe("unsupported");
  });

  it("takes PDFs", () => {
    expect(classifyAttachment("application/pdf", "spec.pdf")).toBe("pdf");
  });

  it("reads text from the media type, the extension, or the bare filename", () => {
    expect(classifyAttachment("text/csv", "rows.csv")).toBe("text");
    expect(classifyAttachment("application/json", "package.json")).toBe("text");
    // The common case: a browser has no table entry for `.log`, so the
    // extension is all there is to go on.
    expect(classifyAttachment("application/octet-stream", "server.log")).toBe("text");
    expect(classifyAttachment("", "LICENSE")).toBe("text");
    expect(classifyAttachment("", "Dockerfile")).toBe("text");
  });

  it("takes Word, Excel and PowerPoint files by their extension or media type, and none of their older or OpenDocument formats (AFK-14763)", () => {
    for (const name of ["brief.docx", "budget.XLSX", "deck.pptx"]) expect(classifyAttachment("application/octet-stream", name)).toBe("office");
    expect(classifyAttachment("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "brief")).toBe("office");
    expect(classifyAttachment("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "budget")).toBe("office");
    expect(classifyAttachment("application/vnd.openxmlformats-officedocument.presentationml.presentation", "deck")).toBe("office");
    for (const name of ["notes.doc", "budget.xls", "deck.ppt", "brief.odt", "budget.ods", "deck.odp", "docx"]) expect(classifyAttachment("application/octet-stream", name)).toBe("unsupported");
    expect(classifyAttachment("application/msword", "notes.doc")).toBe("unsupported");
  });

  it("turns away everything else", () => {
    expect(classifyAttachment("video/quicktime", "demo.mov")).toBe("unsupported");
    expect(classifyAttachment("application/zip", "bundle.zip")).toBe("unsupported");
    expect(classifyAttachment("application/octet-stream", "a.out")).toBe("unsupported");
  });
});

describe("attachmentBlock", () => {
  it("sends an image as a base64 image block", () => {
    expect(attachmentBlock({ name: "shot.png", mediaType: "image/PNG", data: "AAA=" })).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AAA=" },
    });
  });

  it("sends a PDF as a base64 document block titled with its filename", () => {
    expect(
      attachmentBlock({ name: "spec.pdf", mediaType: "application/pdf", data: "AAA=" }),
    ).toEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "AAA=" },
      title: "spec.pdf",
    });
  });

  it("decodes a text file into a text-source document block", () => {
    expect(
      attachmentBlock({ name: "notes.md", mediaType: "text/markdown", data: b64("héllo — ok") }),
    ).toEqual({
      type: "document",
      source: { type: "text", media_type: "text/plain", data: "héllo — ok" },
      title: "notes.md",
    });
  });

  it("sends a Word, Excel or PowerPoint file as a text-source document block of the text read at send, titled with its filename (AFK-14763)", () => {
    expect(attachmentBlock({ name: "brief.docx", mediaType: "", data: "UEsD", text: "Spring launch brief" })).toEqual({
      type: "document",
      source: { type: "text", media_type: "text/plain", data: "Spring launch brief" },
      title: "brief.docx",
    });
  });

  it("refuses an Office file that was never read, rather than sending its message without it", () => {
    expect(() => attachmentBlock({ name: "brief.docx", mediaType: "", data: "UEsD" })).toThrow("afk couldn't read brief.docx: it reached the session unread.");
  });

  it("makes nothing of an unsupported file", () => {
    expect(
      attachmentBlock({ name: "demo.mov", mediaType: "video/quicktime", data: "AAA=" }),
    ).toBeNull();
  });
});

describe("parseAttachments", () => {
  it("accepts an absent field as no attachments", () => {
    expect(parseAttachments(undefined)).toEqual([]);
    expect(parseAttachments(null)).toEqual([]);
  });

  it("rejects a malformed field rather than storing half a message", () => {
    expect(parseAttachments("nope")).toBeNull();
    expect(parseAttachments([{ name: "a.png" }])).toBeNull();
    expect(parseAttachments([{ name: "", mediaType: "image/png", data: "AA" }])).toBeNull();
  });

  it("drops unsupported files, which are not malformed", () => {
    expect(
      parseAttachments([
        { name: "shot.png", mediaType: "image/png", data: "AA" },
        { name: "demo.mov", mediaType: "video/quicktime", data: "BB" },
      ]),
    ).toEqual([{ name: "shot.png", mediaType: "image/png", data: "AA" }]);
  });

  it("takes an Office file's name, type and bytes alone: a `text` posted in the body never reaches a block (AFK-14763)", () => {
    const parsed = parseAttachments([{ name: "brief.docx", mediaType: "", data: "UEsD", text: "made up by hand" }])!;
    expect(parsed).toEqual([{ name: "brief.docx", mediaType: "", data: "UEsD" }]);
    expect(() => attachmentBlock(parsed[0])).toThrow("it reached the session unread");
  });
});

describe("unsupportedTypesMessage", () => {
  it("is one sentence for the composer and add_asset, naming the Office files afk reads, and pluralises (AFK-14763)", () => {
    expect(unsupportedTypesMessage(["notes.doc"])).toBe(
      "Unsupported file type: notes.doc. Supported types: images (PNG, JPG, GIF, WebP), text files, PDFs, and Word, Excel and PowerPoint files (DOCX, XLSX, PPTX).",
    );
    expect(unsupportedTypesMessage(["a.mov", "b.zip"])).toBe(
      "Unsupported file types: a.mov, b.zip. Supported types: images (PNG, JPG, GIF, WebP), text files, PDFs, and Word, Excel and PowerPoint files (DOCX, XLSX, PPTX).",
    );
  });
});

describe("officeSizeRefusal", () => {
  it("refuses an Office file past the cap in the size words, a part of a MB rounded up, and passes one at it", () => {
    expect(OFFICE_MAX_BYTES).toBe(32 * 2 ** 20);
    expect(officeSizeRefusal("deck.pptx", OFFICE_MAX_BYTES)).toBeNull();
    expect(officeSizeRefusal("deck.pptx", OFFICE_MAX_BYTES + 1)).toBe("deck.pptx is 32.1 MB, more than the 32 MB afk reads.");
    expect(officeSizeRefusal("deck.pptx", 40 * 2 ** 20)).toBe("deck.pptx is 40 MB, more than the 32 MB afk reads.");
  });
});
