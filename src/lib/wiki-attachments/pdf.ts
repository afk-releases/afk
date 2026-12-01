import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { PDF_PAGES, pageCapWords } from "./limits.ts";
import { AttachmentRefused } from "./zip.ts";

/**
 * A PDF read as text (AFK-10339), page by page, in the worker `read.ts`
 * starts, by pdf.js: pinned, pure JavaScript and text-only, the Security
 * lead's call (AFK-10317). The pinned build carries no eval or `new
 * Function` at all (`pdf.test.ts` holds it so); `isEvalSupported` is still
 * passed false, and fonts are never loaded as faces or fetched: no standard
 * font, cmap or wasm location is given, so a PDF's embedded font program is
 * only read for the text it maps, and nothing is read from disk or the
 * network. What is left to a hostile file is a hang or a memory blow-up,
 * which the worker's time cap and heap end.
 *
 * Imported only by the worker, so no bundle of the server carries pdf.js,
 * and under Node's type stripping, so every relative import names its
 * file's extension.
 */

export async function pdfText(bytes: Uint8Array, file: string, most = PDF_PAGES): Promise<string> {
  const task = getDocument({
    data: bytes,
    // Gone from the pinned pdf.js, along with the eval it switched off; passed still, so a build that brought it back starts with it off.
    ...({ isEvalSupported: false } as object),
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    enableXfa: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    let doc;
    try {
      doc = await task.promise;
    } catch (e) {
      const name = (e as Error).name;
      if (name === "PasswordException") throw new AttachmentRefused(`afk couldn't read ${file}: it is locked with a password.`);
      if (name === "InvalidPDFException") throw new AttachmentRefused(`afk couldn't read ${file}: it isn't a PDF afk can read.`);
      throw e;
    }
    const pages = doc.numPages;
    const read = Math.min(pages, most);
    const out: string[] = [];
    for (let n = 1; n <= read; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
      page.cleanup();
      text = text.replace(/[ \t]+\n/g, "\n").trim();
      out.push(`## Page ${n}`, "", text || "(no text on this page)", "");
    }
    if (pages > read) out.push(pageCapWords(file, pages, read));
    return out.join("\n").trim();
  } finally {
    await task.destroy();
  }
}
