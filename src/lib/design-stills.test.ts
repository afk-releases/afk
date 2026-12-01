// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { printHostHtml, stillHostHtml } from "./design-pages";
import { heightReport, stillsBrowsers } from "./design-stills";
import { pdfFileName, type Board, type DesignVersion } from "./designs";

const board: Board = { file: "a.html", title: 'A "quoted" board', frame: "desk", w: 1280, h: 800 };

describe("design stills (AFK-846)", () => {
  // The renderer's page holds the board as the design page does: the frame
  // is pinned here as AFK-845 pinned afk's others, since the browser test
  // that renders one cannot run in the lander's container.
  it("frames the board alone, locked down, at its manifest size", () => {
    const doc = new DOMParser().parseFromString(stillHostHtml(board, "http://127.0.0.1:1/d/T/a.html"), "text/html");
    const frames = [...doc.querySelectorAll("iframe")];
    expect(frames).toHaveLength(1);
    expect(frames[0].getAttribute("sandbox")).toBe("allow-scripts");
    expect(frames[0].getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frames[0].getAttribute("width")).toBe("1280");
    expect(frames[0].getAttribute("height")).toBe("800");
    expect(frames[0].hasAttribute("allow")).toBe(false);
    expect(frames[0].getAttribute("loading")).toBeNull();
    expect(doc.querySelectorAll("script")).toHaveLength(0);
    expect(frames[0].getAttribute("title")).toBe(board.title);
  });

  // The print page (AFK-973) holds each board in exactly the still page's
  // frame, on a page of its own size, with a heading per board for the
  // outline and nothing that runs.
  it("prints every board in reading order, each locked down on a page of its own size", () => {
    const phone: Board = { file: "m/b.html", title: "Phone <b>", frame: "phone", w: 390, h: 844 };
    const version: DesignVersion = {
      designId: "d",
      version: 2,
      manifest: { title: "The <design>", boards: [board, phone, { ...board, file: "c.html", title: "C" }], notes: [{ text: "not printed" }] },
      note: "",
      sessionId: null,
      createdAt: "",
      files: [],
    };
    const html = printHostHtml(version, "TOKEN");
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.title).toBe("The <design>");
    const frames = [...doc.querySelectorAll("iframe")];
    expect(frames.map((f) => f.getAttribute("src"))).toEqual(["/d/TOKEN/a.html", "/d/TOKEN/m/b.html", "/d/TOKEN/c.html"]);
    for (const [i, b] of [board, phone, board].entries()) {
      expect(frames[i].getAttribute("sandbox")).toBe("allow-scripts");
      expect(frames[i].getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(frames[i].getAttribute("width")).toBe(String(b.w));
      expect(frames[i].getAttribute("height")).toBe(String(b.h));
      expect(frames[i].hasAttribute("allow")).toBe(false);
      expect(frames[i].getAttribute("loading")).toBeNull();
    }
    expect([...doc.querySelectorAll("h2")].map((h) => h.textContent)).toEqual([board.title, "Phone <b>", "C"]);
    expect([...doc.querySelectorAll("section")].map((s) => s.getAttribute("style"))).toEqual([
      "page:s1280x800;width:1280px;height:800px",
      "page:s390x844;width:390px;height:844px",
      "page:s1280x800;width:1280px;height:800px",
    ]);
    // One @page per size, margins of 0.
    expect(html.match(/@page s\d+x\d+\{size:\d+px \d+px;margin:0\}/g)).toEqual([
      "@page s1280x800{size:1280px 800px;margin:0}",
      "@page s390x844{size:390px 844px;margin:0}",
    ]);
    expect(doc.querySelectorAll("script")).toHaveLength(0);
    expect(html).not.toContain("not printed");
  });

  it("names a PDF after its design's title and version, in plain ASCII", () => {
    expect(pdfFileName("Garden planner", 3)).toBe("Garden planner v3.pdf");
    expect(pdfFileName('Café — "board" / A:B', 1)).toBe("Cafe - -board- - A-B v1.pdf");
    expect(pdfFileName("日本", 2)).toBe("design v2.pdf");
  });

  it("reports any board drawn taller than its h, a page drawn shorter, and not rounding", () => {
    expect(heightReport(board, 801)).toBeNull();
    expect(heightReport(board, null)).toBeNull();
    expect(heightReport(board, 1400)).toMatch(/renders 1400px tall .* cut off; set h to 1400/);
    // A screen with room below its last row is a screen.
    expect(heightReport(board, 600)).toBeNull();
    expect(heightReport({ ...board, frame: "page" }, 600)).toMatch(/200px of blank; set h to 600/);
  });

  it("names only browsers that are there, the one it is told first", () => {
    expect(stillsBrowsers({ AFK_STILLS_BROWSER: "/nonexistent/chrome" }, "/nonexistent-home")).not.toContain("/nonexistent/chrome");
    expect(stillsBrowsers({ AFK_STILLS_BROWSER: process.execPath }, "/nonexistent-home")[0]).toBe(process.execPath);
  });
});
