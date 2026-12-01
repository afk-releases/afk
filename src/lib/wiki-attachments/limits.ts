/**
 * The bound on a wiki attachment's size (AFK-10338), shared by the tool and
 * each adapter's download: afk's server holds a download in memory, so a
 * file over it is refused unread, by the size the wiki states where it
 * states one, and otherwise as soon as its bytes pass it.
 */
export const MAX_ATTACHMENT_BYTES = 50 * 2 ** 20;

/** `design.zip is 60 MB, more than the 50 MB afk reads.`, a part of a MB rounded up so it never reads as 50. */
export function sizeWords(file: string, bytes: number): string {
  const mb = Math.ceil((bytes / 2 ** 20) * 10) / 10;
  return `${file} is ${mb.toLocaleString("en-GB", { maximumFractionDigits: 1 })} MB, more than the ${MAX_ATTACHMENT_BYTES / 2 ** 20} MB afk reads.`;
}

/**
 * The most pages of one PDF afk reads: past it, the first pages and a line
 * saying so (AFK-10339, AFK-10315's answer). It protects the worker's time:
 * every call parses the file again up to here, `from` included, inside the
 * 20 s `PARSE_CAP_MS` and the 256 MB `WORKER_HEAP_MB`, which alone stop a
 * hostile file, so this bounds an ordinary one. 200 pages of dense text, at
 * about 3,000 characters a page, is some 600,000 characters, six cuts of
 * 100,000 to read on through and about 1.2 MB of heap; the 210-page
 * fixture's 200 pages parsed in 468 ms at a 45.6 MiB worker heap on a copy,
 * so a page may take some 40 times that before the cap meets the time cap.
 * Most documents and runbooks fall under it whole.
 */
export const PDF_PAGES = 200;

/** The line a PDF past the page cap ends in: `handbook.pdf has 210 pages: afk read the first 200.` */
export function pageCapWords(file: string, pages: number, read = PDF_PAGES): string {
  return `${file} has ${pages.toLocaleString("en-GB")} pages: afk read the first ${read.toLocaleString("en-GB")}.`;
}
