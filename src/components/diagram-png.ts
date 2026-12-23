"use client";

import { MAX_DIAGRAM_BYTES } from "@/lib/review-send";

/**
 * A mermaid diagram drawn again in the print colours and taken as a PNG
 * (AFK-14486, the plan's Decided 10): what *Send for review…* sends for each
 * of a version's diagrams, and *Publish to Confluence…* where afk holds none
 * of the version's yet (AFK-14935), since the share page, its PDF and
 * Confluence are white paper. Only the presser's browser draws mermaid: no
 * server does.
 *
 * Ink on white, AFK-13840's print tokens (Catppuccin Latte's greys, Mocha's
 * crust as the ink), every name `MERMAID_CONFIG` in `Markdown.tsx` sets
 * given its print colour, so nothing of the screen's dark theme is left.
 * Labels are SVG text rather than HTML (`htmlLabels: false`): a drawing
 * holding HTML would taint the canvas it is taken from. An SVG drawn as an
 * image loads no web font, so the family is a system one.
 */
const INK = "#11111b";
const MUTED = "#5c5f77";
const FILL = "#eff1f5";
const FILL2 = "#e6e9ef";
const RULE = "#bcc0cc";
const RULE2 = "#9ca0b0";
const PAPER = "#ffffff";

export const PRINT_MERMAID_CONFIG = {
  startOnLoad: false,
  suppressErrorRendering: true,
  theme: "base" as const,
  darkMode: false,
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  themeVariables: {
    darkMode: false,
    background: PAPER,
    fontFamily: "Helvetica, Arial, sans-serif",
    primaryColor: FILL,
    primaryTextColor: INK,
    primaryBorderColor: RULE2,
    secondaryColor: FILL2,
    secondaryTextColor: INK,
    secondaryBorderColor: RULE2,
    tertiaryColor: PAPER,
    tertiaryTextColor: INK,
    tertiaryBorderColor: RULE,
    lineColor: MUTED,
    textColor: INK,
    titleColor: INK,
    mainBkg: FILL,
    nodeBorder: RULE2,
    nodeTextColor: INK,
    clusterBkg: PAPER,
    clusterBorder: RULE,
    edgeLabelBackground: PAPER,
    noteBkgColor: FILL2,
    noteTextColor: INK,
    noteBorderColor: RULE2,
    errorBkgColor: "#d20f39",
    errorTextColor: PAPER,
    actorBkg: FILL,
    actorBorder: RULE2,
    actorTextColor: INK,
    actorLineColor: MUTED,
    signalColor: INK,
    signalTextColor: INK,
    labelBoxBkgColor: FILL2,
    labelBoxBorderColor: RULE2,
    labelTextColor: INK,
    loopTextColor: INK,
    activationBkgColor: FILL2,
    activationBorderColor: RULE2,
    sequenceNumberColor: PAPER,
    labelColor: INK,
    transitionColor: MUTED,
    transitionLabelColor: INK,
    stateBkg: FILL,
    stateBorder: RULE2,
    stateLabelColor: INK,
    altBackground: PAPER,
    compositeBackground: PAPER,
    compositeTitleBackground: FILL,
    compositeBorder: RULE,
    innerEndBackground: RULE2,
    specialStateColor: INK,
    attributeBackgroundColorOdd: PAPER,
    attributeBackgroundColorEven: FILL,
  },
};

/** How much larger than its drawn size a diagram is taken, and the smaller one tried where that runs past the bound. */
const SCALES = [2, 1];

/** Draw one mermaid source in the print colours and take it as PNG bytes no larger than `maxBytes`. */
export async function diagramPng(source: string, id: string, maxBytes: number): Promise<Uint8Array> {
  const mermaid = (await import("mermaid")).default;
  mermaid.initialize(PRINT_MERMAID_CONFIG);
  const { svg } = await mermaid.render(`review-${id}`, source);
  const { file, w, h } = sized(svg);
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    let png = await take(img, w, h, SCALES[0]);
    for (const scale of SCALES.slice(1)) if (png.length > maxBytes) png = await take(img, w, h, scale);
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** How a send words a fence that won't draw: its number, its alt and why. */
const SEND_UNDRAWN = (n: number, alt: string, why: string) => `Couldn't draw diagram ${n} (${alt}): ${why}`;

/** Each fence drawn in the print colours, in order; a fence that won't draw is refused in `words`, naming it (a send's unless told otherwise). */
export async function fencePngs(fences: { hash: string; source: string; alt: string }[], words = SEND_UNDRAWN): Promise<Uint8Array[]> {
  const pngs: Uint8Array[] = [];
  for (const [i, f] of fences.entries()) {
    const png = await diagramPng(f.source, f.hash.slice(0, 12), MAX_DIAGRAM_BYTES).catch((e: unknown) => {
      throw new Error(words(i + 1, f.alt, e instanceof Error ? e.message : String(e)));
    });
    pngs.push(png);
  }
  return pngs;
}

/** The drawing as a file of its own, given the size its viewBox names, since an image of it has none otherwise. */
function sized(svg: string): { file: Blob; w: number; h: number } {
  const el = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
  const box = (el.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const w = Math.ceil(box[2] || 800);
  const h = Math.ceil(box[3] || 600);
  el.setAttribute("width", String(w));
  el.setAttribute("height", String(h));
  el.removeAttribute("style");
  return { file: new Blob([new XMLSerializer().serializeToString(el)], { type: "image/svg+xml" }), w, h };
}

async function take(img: HTMLImageElement, w: number, h: number, scale: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = w * scale;
  canvas.height = h * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("this browser gave no canvas to draw on");
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("this browser couldn't make a PNG of it");
  return new Uint8Array(await blob.arrayBuffer());
}
