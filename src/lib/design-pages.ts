import { readFileSync } from "node:fs";
import path from "node:path";
import type { Board, DesignVersion } from "./designs.ts";

/**
 * What the design origin (`design-origin.ts`) serves of afk's own: its fonts,
 * and the bodies of the share, still and print pages. The origin's rules (its
 * tokens, its CSPs and headers, which page a request may open) stay there,
 * which the guardrail manifest holds; this is only how the pages look
 * (AFK-1371). Every page frames a design `sandbox="allow-scripts"`, and the
 * design's own CSP sandboxes it whatever the frame says.
 */

/** afk's fonts, read once. They ship beside the server (`next.config.ts` traces `design-fonts/`). */
const FONTS: Record<string, string> = { "Geist.woff2": "Geist.woff2", "GeistMono.woff2": "GeistMono.woff2" };
const fontCache = new Map<string, Buffer>();
/** Where afk's own fonts are read from: the server's working directory, or where the runner says (AFK-962). */
let fontsDir: string | null = null;

/** Read afk's fonts from `dir`: the runner in a pod, whose working directory is the session's. */
export function useDesignFonts(dir: string): void {
  fontsDir = dir;
}

export function font(name: string): Buffer | null {
  if (!FONTS[name]) return null;
  let bytes = fontCache.get(name);
  if (!bytes) {
    try {
      bytes = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ fontsDir ?? path.join(/*turbopackIgnore: true*/ process.cwd(), "design-fonts"), FONTS[name]));
    } catch {
      return null;
    }
    fontCache.set(name, bytes);
  }
  return bytes;
}

/** `<link rel="stylesheet" href="/fonts/geist.css">` gives a design afk's two faces. */
export const FONTS_CSS = `@font-face{font-family:"Geist";font-style:normal;font-weight:100 900;font-display:swap;src:url(/fonts/Geist.woff2) format("woff2")}
@font-face{font-family:"Geist Mono";font-style:normal;font-weight:100 900;font-display:swap;src:url(/fonts/GeistMono.woff2) format("woff2")}
`;

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The still page's body: one board at its size, as the board-alone page frames it, and no script. */
export function stillHostHtml(board: Board, src: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}iframe{border:0;display:block}</style></head><body><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${esc(src)}" width="${board.w}" height="${board.h}" title="${esc(board.title)}"></iframe></body></html>`;
}

/**
 * The print page's body (AFK-973): every board in reading order, each on a
 * page of its own at exactly its manifest size with no margin, in the same
 * sandboxed frame as the still page's. A named `@page` per size gives each
 * page its own; a heading per board, behind its frame, is what Chromium's
 * document outline turns into the PDF's bookmarks. No script.
 */
export function printHostHtml(version: DesignVersion, token: string): string {
  const boards = version.manifest.boards;
  const size = (b: Board) => `s${b.w}x${b.h}`;
  const pages = [...new Map(boards.map((b) => [size(b), b])).values()]
    .map((b) => `@page ${size(b)}{size:${b.w}px ${b.h}px;margin:0}`)
    .join("");
  const sections = boards
    .map((b) => {
      const src = `/d/${token}/${b.file.split("/").map(encodeURIComponent).join("/")}`;
      return `<section style="page:${size(b)};width:${b.w}px;height:${b.h}px"><h2>${esc(b.title)}</h2><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${esc(src)}" width="${b.w}" height="${b.h}" title="${esc(b.title)}"></iframe></section>`;
    })
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(version.manifest.title)}</title><style>${pages}html,body{margin:0;padding:0;background:#fff}section{position:relative;overflow:hidden;break-after:page}section:last-child{break-after:auto}h2{position:absolute;top:0;left:0;margin:0;font-size:1px;line-height:1px;color:transparent}iframe{border:0;display:block;position:absolute;top:0;left:0;background:#fff}</style></head><body>${sections}</body></html>`;
}

/** The share page: the shared version's boards, captions and notes, and nothing of afk's chrome or names. */
export function sharePage(version: DesignVersion, token: string, pdf: string | null = null): string {
  const m = version.manifest;
  const general = m.notes.filter((n) => !n.board);
  const boards = m.boards
    .map((b) => {
      const notes = m.notes.filter((n) => n.board === b.file);
      const src = `/d/${token}/${b.file.split("/").map(encodeURIComponent).join("/")}`;
      return `<figure class="board ${b.frame}" data-w="${b.w}" data-h="${b.h}">
<figcaption><span class="t">${esc(b.title)}</span><span class="d">${b.w} × ${b.h}</span></figcaption>
<div class="stage"><div class="scaler"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" src="${esc(src)}" width="${b.w}" height="${b.h}" title="${esc(b.title)}"></iframe></div></div>
${notes.map((n) => `<p class="note">${esc(n.text)}</p>`).join("")}
</figure>`;
    })
    .join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(m.title)}</title>
<link rel="stylesheet" href="/fonts/geist.css"><link rel="stylesheet" href="/share.css"></head><body>
<header><h1>${esc(m.title)}</h1>${pdf ? `<a class="pdf" href="${esc(pdf)}" download>Download PDF</a>` : ""}</header>
${general.length ? `<ul class="general">${general.map((n) => `<li>${esc(n.text)}</li>`).join("")}</ul>` : ""}
<main class="grid">${boards}</main>
<script src="/share.js"></script></body></html>`;
}

/** The share page's look: afk's Mocha ramp, written out, since nothing of the board's CSS is here. */
export const SHARE_CSS = `:root{color-scheme:dark;--bg:#11111b;--card:#181825;--fg:#cdd6f4;--mut:#a6adc8;--bd:#313244}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 "Geist",ui-sans-serif,system-ui,sans-serif;padding:16px}
header{margin:0 0 12px;display:flex;flex-wrap:wrap;align-items:center;gap:8px}h1{font-size:18px;font-weight:600;margin:0 auto 0 0}
.pdf{color:var(--fg);text-decoration:none;font-size:13px;font-weight:500;border:1px solid var(--bd);border-radius:6px;padding:5px 10px;background:var(--card)}.pdf:hover{border-color:var(--mut)}
.general{color:var(--mut);margin:0 0 16px;padding-left:18px;max-width:72ch}
.grid{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start}
.board{margin:0;background:var(--card);border:1px solid var(--bd);border-radius:8px;padding:10px;flex:1 1 560px;max-width:100%;min-width:0}
.board.phone{flex:0 1 412px}
figcaption{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--mut);margin-bottom:8px}
figcaption .t{color:var(--fg);font-weight:500}
.stage{position:relative;overflow:hidden;border-radius:4px;background:#000}
.scaler{transform-origin:0 0;position:absolute;top:0;left:0}
iframe{border:0;display:block;background:#fff}
.note{margin:8px 0 0;color:var(--mut);font-size:13px;max-width:72ch}
`;

/** Scales each board to fit its column. It listens for no message from any frame. */
export const SHARE_JS = `(()=>{const fit=()=>{for(const f of document.querySelectorAll('.board')){const st=f.querySelector('.stage'),sc=f.querySelector('.scaler'),w=+f.dataset.w,h=+f.dataset.h;
if(f.classList.contains('phone'))f.style.flexBasis=(w+22)+'px';const k=Math.min(1,Math.max(st.clientWidth,1)/w);sc.style.transform='scale('+k+')';st.style.height=(h*k)+'px';}};
new ResizeObserver(fit).observe(document.body);fit();})();`;
