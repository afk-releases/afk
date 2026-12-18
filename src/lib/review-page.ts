
/**
 * The page a reviewer opens from an artefact's review link (AFK-14486, the
 * design 7e6981a1@3's `share-desk.html`, `share-phone.html` and
 * `share-print.html`): the version alone, on white paper, drawn from the
 * body Confluence will be sent (the converter's HTML half), with the
 * diagrams its sender's browser drew. It imports nothing, since a runner
 * loads the design origin for its helpers. Its title, its description and a
 * byline of the version, *For review* and the day it was sent; no afk
 * chrome, no source, no ref and no person's name. Which version is served,
 * and to whom, is `design-origin.ts`'s.
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The day a version was sent, as the byline reads it, `18 Dec 2026`, in UTC as the server reads it, never a reader's locale. */
export function sentDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

const PRINTER = `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect width="12" height="8" x="6" y="14"/></svg>`;

/**
 * A version as the page shows it, around `body`: the version's storage
 * body drawn as HTML by the converter's other half (`storageHtml`), which
 * the design origin loads only to serve this page.
 */
export function reviewPage(v: { title: string; description: string; version: number; sentAt: string }, body: string): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(v.title)}</title>
<link rel="stylesheet" href="/fonts/geist.css"><link rel="stylesheet" href="/review.css"></head><body>
<header class="sharebar"><span class="lbl">For review</span><button class="btn-paper" type="button" aria-label="Print or save as PDF" title="Print or save as PDF">${PRINTER}<span class="words">Print or save as PDF</span></button></header>
<main class="sheet"><h1>${esc(v.title)}</h1>${v.description ? `<p class="desc">${esc(v.description)}</p>` : ""}<p class="byline">Version ${v.version} · For review · ${esc(sentDay(v.sentAt))}</p>
<div class="md">${body}</div></main>
<script src="/review.js"></script></body></html>`;
}

/** The words a closed link's page says (the design origin's gone page, in words of its own). */
export const REVIEW_GONE = {
  title: "Link closed",
  heading: "This review link has been revoked or has expired.",
  note: "Ask whoever sent it to you for a new link, or for the document as a PDF.",
};

/** The page's look: ink on white paper, as AFK-13840's print tokens are (Catppuccin Latte's greys, Mocha's crust as the ink). */
export const REVIEW_CSS = `:root{color-scheme:light;--ink:#11111b;--muted:#5c5f77;--fill:#eff1f5;--rule:#bcc0cc;--paper:#ffffff}
*{box-sizing:border-box}
body{margin:0;background:var(--fill);color:var(--ink);font:14px/1.6 "Geist",ui-sans-serif,system-ui,sans-serif}
.sharebar{position:sticky;top:0;display:flex;align-items:center;justify-content:space-between;gap:12px;height:56px;padding:0 20px;background:var(--paper);border-bottom:1px solid var(--rule)}
.lbl{color:var(--muted);font-size:13px}
.btn-paper{display:inline-flex;align-items:center;gap:8px;min-height:36px;padding:0 14px;border:1px solid var(--rule);border-radius:8px;background:var(--paper);color:var(--ink);font:500 14px "Geist",ui-sans-serif,system-ui,sans-serif;cursor:pointer}
.btn-paper:hover{background:var(--fill)}.btn-paper:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.i{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.sheet{max-width:840px;margin:32px auto 48px;padding:48px 56px;background:var(--paper);border:1px solid var(--rule);border-radius:8px}
h1{font-size:26px;line-height:1.25;margin:0 0 6px;font-weight:600}
.desc{color:var(--muted);margin:0 0 8px}
.byline{color:var(--muted);font-size:13px;margin:0 0 20px;padding-bottom:16px;border-bottom:1px solid var(--rule)}
.md h1,.md h2,.md h3,.md h4,.md h5,.md h6{margin:20px 0 8px;line-height:1.3;font-weight:600;break-after:avoid}
.md h1{font-size:20px}.md h2{font-size:17px}.md h3{font-size:15px}.md h4,.md h5,.md h6{font-size:14px}
.md p{margin:0 0 10px}.md ul,.md ol{margin:0 0 10px;padding-left:22px}
.md a{color:var(--ink)}
.md code{font-family:"Geist Mono",ui-monospace,monospace;font-size:12.5px;background:var(--fill);border-radius:4px;padding:1px 4px}
.md pre{background:var(--fill);border:1px solid var(--rule);border-radius:8px;padding:12px;white-space:pre-wrap;overflow-wrap:anywhere;break-inside:avoid}
.md pre code{background:none;padding:0}
.md table{border-collapse:collapse;margin:0 0 12px;break-inside:avoid}
.md th,.md td{border:1px solid var(--rule);padding:6px 10px;text-align:left;vertical-align:top}
.md th{background:var(--fill);font-weight:600}
.md blockquote{margin:0 0 10px;padding-left:12px;border-left:3px solid var(--rule);color:var(--muted)}
.md hr{border:0;border-top:1px solid var(--rule);margin:16px 0}
.md img{display:block;max-width:100%;height:auto;margin:4px 0 12px;padding:16px;border:1px solid var(--rule);border-radius:8px;break-inside:avoid}
.gone{max-width:560px;margin:15vh auto;padding:0 20px}.gone h1{font-size:20px}.gone p{color:var(--muted)}
@media (max-width:639px){.sharebar{padding:0 12px 0 16px}.btn-paper{width:44px;height:44px;padding:0;justify-content:center}.btn-paper .words{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.sheet{margin:0;border:0;border-radius:0;padding:20px 16px}h1{font-size:22px}}
@media print{@page{margin:18mm 16mm}body{background:#fff}.sharebar{display:none}.sheet{max-width:none;margin:0;padding:0;border:0;border-radius:0}.md th,.md pre,.md code{print-color-adjust:exact;-webkit-print-color-adjust:exact}}
`;

/** Its one press, Print or save as PDF, and the print Print for review asks for (`?print`) once the page and its diagrams have loaded. */
export const REVIEW_JS = `(()=>{const b=document.querySelector('.btn-paper');if(b)b.addEventListener('click',()=>window.print());
if(new URLSearchParams(location.search).has('print')){const go=()=>setTimeout(()=>window.print(),150);if(document.readyState==='complete')go();else window.addEventListener('load',go);}})();`;
