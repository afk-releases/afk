import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PDF_PAGES, pageCapWords } from "./limits";
import { pdfText } from "./pdf";
import { parseCapWords, readAttachmentText } from "./read";
import { kindOf, typeWords } from "./text";

/**
 * AFK-10339: a PDF is read as text, page by page, by pinned pdf.js with no
 * eval and no fonts loaded or fetched (criterion 2), in AFK-10338's worker
 * under its heap, a page cap and a time cap (criteria 3 and 4), from the
 * fixtures the test adapter serves (criterion 5).
 */

const fixture = (name: string) => new Uint8Array(readFileSync(path.join(__dirname, "..", "connections", "wiki-fixtures", name)));
/** A PDF of `objs`, numbered from 1 with the catalog first, and `trailer` added to its trailer. */
function pdfOf(objs: string[], trailer = ""): Uint8Array {
  let out = "%PDF-1.4\n";
  const at: number[] = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

/**
 * A PDF made to take long: every one of its `pages` draws the same
 * compressed content stream of `ops` text operators, so a few kilobytes
 * keep a parser busy for many seconds.
 */
function slowPdf(pages: number, ops: number): Uint8Array {
  const stream = deflateSync(Buffer.from(`BT /F1 12 Tf 10 10 Td ${"(a) Tj ".repeat(ops)}ET`, "latin1"));
  const kids = Array.from({ length: pages }, (_, i) => `${i + 5} 0 R`).join(" ");
  return pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n${stream.toString("latin1")}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...Array.from({ length: pages }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 3 0 R >>"),
  ]);
}

/** A PDF of two pages, the first with a line of text and the second with no content at all. */
function blankPagePdf(): Uint8Array {
  const text = "BT /F1 12 Tf 10 10 Td (Only the first page says anything.) Tj ET";
  return pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 3 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[n] = data[n] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

/**
 * A PDF locked with a user password, by the standard security handler at
 * its oldest (V1, R2: a 40-bit RC4 key from MD5), as the PDF reference
 * gives its O and U entries. It holds no string or stream to encrypt.
 */
function lockedPdf(user: string, owner: string): Uint8Array {
  const PAD = Buffer.from("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A", "hex");
  const padded = (p: string) => Buffer.concat([Buffer.from(p, "latin1"), PAD]).subarray(0, 32);
  const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();
  const o = rc4(md5(padded(owner)).subarray(0, 5), padded(user));
  const p = Buffer.alloc(4);
  p.writeInt32LE(-4);
  const id = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const u = rc4(md5(padded(user), o, p, id).subarray(0, 5), PAD);
  return pdfOf(
    [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
      `<< /Filter /Standard /V 1 /R 2 /O <${o.toString("hex")}> /U <${u.toString("hex")}> /P -4 >>`,
    ],
    ` /Encrypt 4 0 R /ID [<${id.toString("hex")}> <${id.toString("hex")}>]`,
  );
}

const read = (bytes: Uint8Array, file: string, capMs?: number) => readAttachmentText({ bytes, kind: "pdf", file, from: 0, most: 100_000 }, capMs);

describe("which files read as a PDF", () => {
  it("takes a .pdf by its name or application/pdf by its type", () => {
    expect(kindOf("runbook.pdf", "")).toBe("pdf");
    expect(kindOf("RUNBOOK.PDF", "application/octet-stream")).toBe("pdf");
    expect(kindOf("scan", "application/pdf; charset=binary")).toBe("pdf");
    // The refusal AFK-10338 gave a PDF is never reached for one now; another type keeps it.
    expect(kindOf("photo.png", "image/png")).toBeNull();
    expect(typeWords("photo.png", "image/png")).toBe("photo.png is a PNG file, which afk can't read as text.");
  });
});

describe("a PDF's text (criteria 1 and 7)", () => {
  it("reads each page under its heading, in a PDF carrying an embedded font program", async () => {
    const bytes = fixture("runbook.pdf");
    // The fixture embeds a subset of DejaVu Sans as a TrueType font program, which pdf.js reads for the text it maps.
    expect(Buffer.from(bytes).toString("latin1")).toContain("/FontFile2");
    expect(await pdfText(bytes, "runbook.pdf")).toBe(
      [
        "## Page 1",
        "",
        "Release runbook, page 1",
        "Step 1: check the hub answers before the next step.",
        "",
        "## Page 2",
        "",
        "Release runbook, page 2",
        "Step 2: check the hub answers before the next step.",
      ].join("\n"),
    );
  });

  it("reads the first pages of a PDF past the page cap, then says how many it has (criterion 3)", async () => {
    const text = await pdfText(fixture("handbook.pdf"), "handbook.pdf");
    expect(PDF_PAGES).toBe(200);
    expect(text).toContain("## Page 200\n\nRelease runbook, page 200");
    expect(text).not.toContain("## Page 201");
    expect(text.endsWith("\n\nhandbook.pdf has 210 pages: afk read the first 200.")).toBe(true);
    expect(pageCapWords("manual.pdf", 1500)).toBe("manual.pdf has 1,500 pages: afk read the first 200.");
  });

  it("writes a page with no text as saying so, under its heading", async () => {
    expect(await pdfText(blankPagePdf(), "blank.pdf")).toBe("## Page 1\n\nOnly the first page says anything.\n\n## Page 2\n\n(no text on this page)");
  });

  it("refuses a PDF locked with a password in words, in the worker as out of it", async () => {
    await expect(pdfText(lockedPdf("secret", "owner"), "locked.pdf")).rejects.toThrow("afk couldn't read locked.pdf: it is locked with a password.");
    await expect(read(lockedPdf("secret", "owner"), "locked.pdf")).rejects.toThrow("afk couldn't read locked.pdf: it is locked with a password.");
  });

  it("refuses a file that isn't a PDF in words", async () => {
    await expect(pdfText(new Uint8Array(Buffer.from("not a pdf at all")), "fake.pdf")).rejects.toThrow("afk couldn't read fake.pdf: it isn't a PDF afk can read.");
  });
});

describe("in the worker (criteria 3 and 4)", () => {
  it("reads a PDF through the worker, cut from `from`, with the whole text's length", async () => {
    const whole = await read(fixture("handbook.pdf"), "handbook.pdf");
    expect(whole.text.length).toBe(whole.length);
    expect(whole.text).toContain("handbook.pdf has 210 pages: afk read the first 200.");
    const tail = await readAttachmentText({ bytes: fixture("handbook.pdf"), kind: "pdf", file: "handbook.pdf", from: 100, most: 50 });
    expect(tail).toEqual({ text: whole.text.slice(100, 150), length: whole.length });
  });

  it("terminates a parse past its cap in the cap's words, while the server's thread answers a steady GET", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const waits: number[] = [];
    let reading = true;
    const steady = (async () => {
      while (reading) {
        const at = performance.now();
        await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
        waits.push(performance.now() - at);
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    try {
      // 200 pages of 200,000 operators each: tens of seconds of parsing, cut at 2 s, two at once as the slots allow.
      const slow = slowPdf(200, 200_000);
      expect(slow.byteLength).toBeLessThan(100_000);
      const parses = [read(slow, "slow.pdf", 2000), read(slowPdf(200, 200_000), "second.pdf", 2000)];
      await expect(parses[0]).rejects.toThrow(parseCapWords("slow.pdf", 2000));
      await expect(parses[1]).rejects.toThrow("afk stopped reading second.pdf after 2 s.");
    } finally {
      reading = false;
      await steady;
      server.close();
    }
    expect(waits.length).toBeGreaterThan(20);
    // A GET on an idle loopback takes a few ms; one held behind a parse on this thread would wait the parse's whole 2 s.
    expect(Math.max(...waits)).toBeLessThan(150);
  });
});

describe("the pinned pdf.js (criterion 2)", () => {
  const req = createRequire(import.meta.url);
  const dir = path.dirname(req.resolve("pdfjs-dist/package.json"));

  it("is 6.5.438, pinned exactly", () => {
    expect(JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).version).toBe("6.5.438");
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.dependencies["pdfjs-dist"]).toBe("6.5.438");
    // Its optional native canvas is never installed: text needs none, and pure JavaScript is the call.
    expect(pkg.pnpm.ignoredOptionalDependencies).toContain("@napi-rs/canvas");
  });

  it("carries no eval and no `new Function` in the build the worker runs", () => {
    for (const file of ["legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs"]) {
      const source = readFileSync(path.join(dir, file), "utf8");
      expect(source, file).not.toMatch(/\bnew Function\s*\(|(?<![.\w])eval\s*\(/);
    }
  });
});
