// @vitest-environment jsdom
//
// AFK-3512. Every C4 drawing is framed to its shapes, with each line's
// label on its line over a backing of the ground it sits on. AFK-3516: the
// label keeps off boxes' and boundaries' text, arrowheads and other labels.
// jsdom has no layout, so `getBBox` is stood in for where a test needs it.

import { afterEach, describe, expect, it } from "vitest";
import { frameC4 } from "./c4-frame";

const NS = "http://www.w3.org/2000/svg";

/** What Mermaid's C4 draws for two `Rel`s: a line with an arrowhead then its label, the second as a curved path. */
function drawing(role = "c4"): SVGSVGElement {
  const host = document.createElement("div");
  host.style.backgroundColor = "rgb(24, 24, 37)";
  host.innerHTML = `<svg xmlns="${NS}" aria-roledescription="${role}" viewBox="-50 -210 500 600">
    <defs><marker id="arrowhead"><path d="M 0 0 L 10 5" marker-end="url(#x)" /></marker></defs>
    <rect x="0" y="0" width="100" height="60" />
    <line x1="100" y1="30" x2="300" y2="30" marker-end="url(#arrowhead)" />
    <text x="260" y="25">Uses · events</text>
    <path d="M100,60 Q200,120 300,200" marker-end="url(#arrowhead)" />
    <text x="250" y="110">Reads</text>
    <text x="250" y="124">[HTTPS]</text>
  </svg>`;
  document.body.append(host);
  return host.querySelector("svg")!;
}

/** A layout stand-in: every element measures as this box, or the drawing alone as `whole` where given. */
function measure(svg: SVGSVGElement, box: { x: number; y: number; width: number; height: number }, whole = box) {
  const bbox = () => box as DOMRect;
  for (const el of svg.querySelectorAll("*")) Object.assign(el, { getBBox: bbox });
  Object.assign(svg, { getBBox: () => whole as DOMRect });
}

/**
 * A closer layout stand-in: a text measures 6px a character and 12px high
 * about its `x` and `y`, as Mermaid middle-anchors it, its rows stacked when
 * set as more than one `tspan`; a box measures as the `data-box` it is given.
 */
function lay(svg: SVGSVGElement) {
  for (const el of svg.querySelectorAll("*")) {
    Object.assign(el, {
      getBBox: () => {
        const box = el.getAttribute("data-box");
        if (box) {
          const [x, y, width, height] = box.split(" ").map(Number);
          return { x, y, width, height } as DOMRect;
        }
        if (el.tagName !== "text") return { x: 0, y: 0, width: 0, height: 0 } as DOMRect;
        const rows = el.querySelectorAll("tspan").length > 1 ? [...el.querySelectorAll("tspan")].map((t) => t.textContent ?? "") : [el.textContent ?? ""];
        const width = 6 * Math.max(...rows.map((r) => r.length));
        const height = 12 * rows.length;
        return { x: Number(el.getAttribute("x")) - width / 2, y: Number(el.getAttribute("y")) - height / 2, width, height } as DOMRect;
      },
    });
  }
  Object.assign(svg, { getBBox: () => ({ x: 0, y: 0, width: 600, height: 400 }) as DOMRect });
}

/** Two boxes as Mermaid draws them, each a group of a group holding its name, and lines between them with labels. */
function boxes(lines: string, boundary = ""): SVGSVGElement {
  const host = document.createElement("div");
  host.innerHTML = `<svg xmlns="${NS}" aria-roledescription="c4">
    <g><g data-box="0 0 100 60"><rect /><g><text x="50" y="30" data-box="20 22 60 16">Web</text></g></g></g>
    <g><g data-box="180 0 100 60"><rect /><g><text x="230" y="30" data-box="200 22 60 16">Postgres</text></g></g></g>
    ${boundary}
    <g>${lines}</g>
  </svg>`;
  document.body.append(host);
  const svg = host.querySelector("svg")!;
  lay(svg);
  return svg;
}

const overlaps = (a: DOMRect, b: DOMRect) =>
  Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) && Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);

/** Each placed label's box, and every other text's. */
function placed(svg: SVGSVGElement) {
  const texts = [...svg.querySelectorAll("text")];
  return {
    labels: texts.filter((t) => t.hasAttribute("data-c4-label")).map((t) => t.getBBox()),
    others: texts.filter((t) => !t.hasAttribute("data-c4-label")).map((t) => t.getBBox()),
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("frameC4", () => {
  it("moves each label to its line's middle, over a backing of the ground it sits on", () => {
    const svg = drawing();
    measure(svg, { x: 10, y: 20, width: 40, height: 12 });
    frameC4(svg);
    const texts = [...svg.querySelectorAll("text")];
    expect(texts.map((t) => t.getAttribute("x"))).toEqual(["200", "200", "200"]);
    const backs = [...svg.querySelectorAll("rect.c4-label-back")] as SVGRectElement[];
    expect(backs).toHaveLength(3);
    expect(backs.every((b) => b.nextElementSibling?.tagName === "text")).toBe(true);
    expect(backs[0].style.fill).toBe("rgb(24, 24, 37)");
    expect(backs[0].getAttribute("x")).toBe("6");
  });

  it("draws the frame in to what the drawing holds, with 12px of room", () => {
    const svg = drawing();
    measure(svg, { x: 0, y: 0, width: 300, height: 200 });
    frameC4(svg);
    expect(svg.getAttribute("viewBox")).toBe("-12 -12 324 224");
    expect(svg.style.maxWidth).toBe("324px");
  });

  it("leaves a drawing with no layout as Mermaid drew it, and frames it once it has one", () => {
    const svg = drawing();
    frameC4(svg);
    expect(svg.dataset.c4Framed).toBeUndefined();

    // Drawn in a hidden pane: everything measures 0×0.
    measure(svg, { x: 0, y: 0, width: 0, height: 0 });
    expect(frameC4(svg)).toBe(false);
    expect(svg.getAttribute("viewBox")).toBe("-50 -210 500 600");
    expect(svg.querySelectorAll("rect.c4-label-back")).toHaveLength(0);
    expect(svg.querySelector("text")!.getAttribute("x")).toBe("260");

    // Shown.
    measure(svg, { x: 10, y: 20, width: 40, height: 12 }, { x: 0, y: 0, width: 300, height: 200 });
    expect(frameC4(svg)).toBe(true);
    expect(svg.getAttribute("viewBox")).toBe("-12 -12 324 224");
    expect(svg.querySelectorAll("rect.c4-label-back")).toHaveLength(3);
    expect(svg.querySelector("text")!.getAttribute("x")).toBe("200");
  });

  it("is done once per drawing, and never to a chart that isn't C4", () => {
    const svg = drawing();
    measure(svg, { x: 0, y: 0, width: 300, height: 200 });
    expect(frameC4(svg)).toBe(true);
    expect(frameC4(svg)).toBe(true);
    expect(svg.querySelectorAll("rect.c4-label-back")).toHaveLength(3);

    const flow = drawing("flowchart-v2");
    measure(flow, { x: 0, y: 0, width: 300, height: 200 });
    expect(frameC4(flow)).toBe(false);
    expect(flow.getAttribute("viewBox")).toBe("-50 -210 500 600");
    expect(flow.querySelector("text")!.getAttribute("x")).toBe("260");
  });

  it("moves a label along its line off a box's text it would cover at the middle", () => {
    // A long line from Web passing behind Postgres's name at its middle.
    const svg = boxes(`<line x1="50" y1="60" x2="410" y2="0" marker-end="url(#a)" /><text x="230" y="30">Reads</text>`);
    frameC4(svg);
    const { labels, others } = placed(svg);
    expect(labels).toHaveLength(1);
    expect(others.some((o) => overlaps(labels[0], o))).toBe(false);
    expect(svg.querySelector("text[data-c4-label]")!.getAttribute("x")).not.toBe("230");
  });

  it("sets a label onto rows where nowhere along a short line between neighbouring boxes is clear", () => {
    const svg = boxes(`<line x1="100" y1="30" x2="180" y2="30" marker-end="url(#a)" /><text x="140" y="30"><tspan dy="0">Reads and writes every order</tspan></text>`);
    frameC4(svg);
    const label = svg.querySelector("text[data-c4-label]")!;
    expect(label.querySelectorAll("tspan").length).toBeGreaterThan(1);
    expect([...label.querySelectorAll("tspan")].map((t) => t.textContent).join(" ")).toBe("Reads and writes every order");
    const { labels, others } = placed(svg);
    expect(others.some((o) => overlaps(labels[0], o))).toBe(false);
  });

  it("keeps a label off a boundary's name", () => {
    const svg = boxes(
      `<line x1="140" y1="200" x2="140" y2="60" marker-end="url(#a)" /><text x="140" y="130">Starts sessions</text>`,
      `<g><rect /><text x="140" y="130" data-box="125 122 30 16">afk</text></g>`,
    );
    frameC4(svg);
    const { labels, others } = placed(svg);
    expect(others.some((o) => overlaps(labels[0], o))).toBe(false);
  });

  it("never draws two lines' labels over each other where the lines leave one box together", () => {
    const svg = boxes(
      [
        `<line x1="50" y1="60" x2="40" y2="300" marker-end="url(#a)" /><text x="45" y="180">Verifies people's ID tokens</text>`,
        `<line x1="50" y1="60" x2="60" y2="300" marker-end="url(#a)" /><text x="55" y="180">Pulls images and tools</text>`,
        `<line x1="50" y1="60" x2="80" y2="300" marker-end="url(#a)" /><text x="65" y="180">Delivers the hub's Terraform</text>`,
      ].join(""),
    );
    frameC4(svg);
    const { labels } = placed(svg);
    expect(labels).toHaveLength(3);
    labels.forEach((a, i) => labels.slice(i + 1).forEach((b) => expect(overlaps(a, b)).toBe(false)));
  });

  it("draws every label after every line, each with its backing and marked with its line", () => {
    const svg = drawing();
    measure(svg, { x: 10, y: 20, width: 40, height: 12 }, { x: 0, y: 0, width: 300, height: 200 });
    frameC4(svg);
    const parts = [...svg.querySelector("line")!.parentElement!.children].filter((el) => el.tagName !== "defs");
    const lastLine = parts.findLastIndex((el) => el.hasAttribute("marker-end"));
    const firstLabel = parts.findIndex((el) => el.hasAttribute("data-c4-label"));
    expect(firstLabel).toBeGreaterThan(lastLine);
    expect([...svg.querySelectorAll("text")].map((t) => t.getAttribute("data-c4-label"))).toEqual(["0", "1", "1"]);
    expect([...svg.querySelectorAll("rect.c4-label-back")].map((r) => r.getAttribute("data-c4-label"))).toEqual(["0", "1", "1"]);
  });
});
