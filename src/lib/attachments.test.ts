import { describe, expect, it } from "vitest";
import {
  attachmentBlock,
  classifyAttachment,
  parseAttachments,
  unsupportedFilesMessage,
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
});

describe("unsupportedFilesMessage", () => {
  it("pluralises, and says what to do instead", () => {
    expect(unsupportedFilesMessage(["a.mov"])).toContain("Unsupported file type: a.mov.");
    expect(unsupportedFilesMessage(["a.mov", "b.zip"])).toContain(
      "Unsupported file types: a.mov, b.zip.",
    );
    expect(unsupportedFilesMessage(["a.mov"])).toContain("absolute file path");
  });
});
