// @vitest-environment jsdom
//
// AFK-1244. An external image in prose makes no request until the reader asks
// for it: loading it would tell its host when the board was read, and from
// where. The board's own images still render inline.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignCard } from "@/lib/design-ref";
import Markdown, { MermaidDiagram, externalImageHost, withScreenUnbounded } from "./Markdown";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";

// Each render() waits on a promise the test settles, so it can look at the
// diagram before mermaid has drawn it.
const drawing = vi.hoisted(() => ({
  pending: [] as { resolve: (v: { svg: string }) => void; reject: (e: unknown) => void }[],
}));
vi.mock("mermaid", () => ({
  default: {
    initialize: () => {},
    render: () =>
      new Promise((resolve, reject) => drawing.pending.push({ resolve, reject })),
  },
}));

afterEach(cleanup);

describe("externalImageHost", () => {
  it("names the host of an absolute or protocol-relative URL", () => {
    expect(externalImageHost("https://tracker.example/p.gif?id=1")).toBe("tracker.example");
    expect(externalImageHost("http://tracker.example:8080/p.gif")).toBe("tracker.example:8080");
    expect(externalImageHost("//tracker.example/p.gif")).toBe("tracker.example");
  });

  it("leaves the board's own paths alone", () => {
    expect(externalImageHost("/api/assets/abc")).toBeNull();
    expect(externalImageHost("diagram.png")).toBeNull();
    expect(externalImageHost(undefined)).toBeNull();
  });
});

describe("Markdown images", () => {
  it("renders an external image as a placeholder with no img until asked", () => {
    const { container, getByRole } = render(
      <Markdown>{"Look: ![a chart](https://tracker.example/p.gif?read=1)"}</Markdown>,
    );
    expect(container.querySelector("img")).toBeNull();
    const button = getByRole("button");
    expect(button.textContent).toContain("a chart");
    expect(button.textContent).toContain("tracker.example");

    fireEvent.click(button);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://tracker.example/p.gif?read=1");
    expect(img?.getAttribute("alt")).toBe("a chart");
  });

  it("keeps the board's own image inline", () => {
    const { container, queryByRole } = render(<Markdown>{"![x](/brand/logo.png)"}</Markdown>);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/brand/logo.png");
    expect(queryByRole("button")).toBeNull();
  });
});

// AFK-3735. An outside link opens a new tab and ends in ↗, held to its last
// word so it never wraps alone; a long address keeps only its tail with it.
describe("Markdown outside links", () => {
  it("ends an outside link in ↗ and opens it in a new tab", () => {
    render(<Markdown>{"See [the fixture tracker](https://tracker.example/p/1) for it."}</Markdown>);
    const link = screen.getByRole("link", { name: "the fixture tracker" });
    expectNewTab(link);
    expect(link.querySelector(".whitespace-nowrap")?.textContent).toBe("tracker");
  });

  it("keeps only a long address's last characters with the mark", () => {
    render(<Markdown>{"https://tracker.example/projects/fixture/issues/12345"}</Markdown>);
    const link = screen.getByRole("link");
    expectNewTab(link);
    expect(link.querySelector(".whitespace-nowrap")?.textContent).toBe("2345");
  });

  it("draws no ↗ on a link to another afk page", () => {
    render(<Markdown>{"See [the doc](doc:d1)."}</Markdown>);
    expect(screen.getByRole("link", { name: "the doc" }).querySelector("svg.lucide-external-link")).toBeNull();
  });
});

// AFK-765. A mermaid fence shows the same source the streaming row showed
// until its diagram draws, and stays source where mermaid refuses it: no
// placeholder line between, and no <pre> inside react-markdown's <pre>.
describe("Markdown mermaid", () => {
  const fence = "```mermaid\ngraph TD; A-->B\n```";

  async function settle(outcome: "drawn" | "refused") {
    await vi.waitFor(() => expect(drawing.pending).toHaveLength(1));
    const call = drawing.pending.shift()!;
    await act(async () => {
      if (outcome === "drawn") call.resolve({ svg: "<svg data-drawn></svg>" });
      else call.reject(new Error("Parse error"));
    });
  }

  function source(container: HTMLElement) {
    const code = container.querySelector("pre > code.language-mermaid");
    return code?.textContent;
  }

  it("shows the source, as streaming does, until the diagram draws", async () => {
    const streamed = render(<Markdown streaming>{fence}</Markdown>);
    const streamingHtml = streamed.container.innerHTML;
    cleanup();

    const { container } = render(<Markdown>{fence}</Markdown>);
    expect(container.innerHTML).toBe(streamingHtml);
    expect(source(container)).toBe("graph TD; A-->B\n");
    expect(container.textContent).not.toContain("rendering diagram");

    await settle("drawn");
    expect(container.querySelector("svg[data-drawn]")).not.toBeNull();
    expect(source(container)).toBeUndefined();
  });

  it("stays as its source, with no nested pre, where mermaid refuses it", async () => {
    const { container } = render(<Markdown>{fence}</Markdown>);
    await settle("refused");
    expect(source(container)).toBe("graph TD; A-->B\n");
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(container.querySelector("svg")).toBeNull();
  });
});

// AFK-2643. A `design:` link draws as its card only on a line of its own.
// Inside a sentence it is a link in the prose, so the sentence reads as one,
// and hovering it shows the still.
describe("Markdown design links", () => {
  const ONE = "11111111-1111-4111-8111-111111111111";
  const TWO = "22222222-2222-4222-8222-222222222222";
  const GONE = "33333333-3333-4333-8333-333333333333";
  const card = (id: string): DesignCard => ({
    id,
    title: id === ONE ? "Fixture checkout" : "Fixture basket",
    version: 2,
    latest: 2,
    pinned: false,
    board: { file: "list.html", title: "List", w: 1280, h: 800 },
    boards: 3,
    still: `/api/designs/${id}/still.png`,
    href: `/designs/${id}?v=2`,
    updatedAt: "2026-10-20T08:00:00.000Z",
  });

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const id = /\/api\/designs\/([^?]+)/.exec(url)?.[1];
        if (id === GONE) return new Response("", { status: 404 });
        return new Response(JSON.stringify(card(id!)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const cards = (c: HTMLElement) => c.querySelectorAll("a.design-card");
  const links = (c: HTMLElement) => c.querySelectorAll("a.design-link");

  it("draws a card for a link alone in its paragraph", async () => {
    const { container } = render(<Markdown>{`Before.\n\n[the screens](design:${ONE})\n\nAfter.`}</Markdown>);
    await screen.findByText("Fixture checkout");
    expect(cards(container)).toHaveLength(1);
    expect(links(container)).toHaveLength(0);
  });

  it("draws a card for a link alone in a list item, image form too", async () => {
    const { container } = render(<Markdown>{`- [the screens](design:${ONE})\n- ![](design:${TWO})`}</Markdown>);
    await screen.findByText("Fixture basket");
    expect(cards(container)).toHaveLength(2);
  });

  it("draws two cards for two links alone on one line, and one alone between breaks", async () => {
    const { container } = render(
      <Markdown>{`Here they are:\n[a](design:${ONE}) [b](design:${TWO})\nand that is all.`}</Markdown>,
    );
    await screen.findByText("Fixture basket");
    expect(cards(container)).toHaveLength(2);
    expect(links(container)).toHaveLength(0);
  });

  it("draws a link inside a sentence, whose hover card shows the still", async () => {
    const { container } = render(
      <Markdown>{`So in the [screens](design:${ONE}@2#list.html) a linked todo gets a row.`}</Markdown>,
    );
    expect(cards(container)).toHaveLength(0);
    const link = screen.getByRole("link", { name: "screens" });
    expect(link.className).toContain("design-link");
    // The page is linked before the design's metadata lands, at the board
    // the link names (AFK-11927): the page's section for a board has the
    // board's file as its id, so the link opens the page there.
    expect(link.getAttribute("href")).toBe(`/designs/${ONE}?v=2#list.html`);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    // Hovering opens the card, after the trigger's delay.
    fireEvent.pointerEnter(link, { pointerType: "mouse" });
    fireEvent.mouseEnter(link);
    fireEvent.mouseMove(link);
    const still = await screen.findByAltText("List", {}, { timeout: 2000 });
    expect(still.getAttribute("src")).toBe(`/api/designs/${ONE}/still.png`);
    expect(screen.getByText("Fixture checkout")).toBeTruthy();
    expect(screen.getByText(/Version 2 · 3 boards/)).toBeTruthy();
    expect(cards(container)).toHaveLength(0);
    await expectAccessible(document.body, "Markdown design link hover card");
  });

  it("names a link with no words by the design's title, and reads a gone one as missing", async () => {
    render(<Markdown>{`See ![](design:${TWO}) and [the old one](design:${GONE}) here.`}</Markdown>);
    await screen.findByRole("link", { name: "Fixture basket" });
    await screen.findByText("the old one — design not found");
    expect(screen.queryByRole("link", { name: /old one/ })).toBeNull();
  });
});

describe("Markdown refs on a line of their own (AFK-2089)", () => {
  it("marks a ref with no words on its line a control, and leaves one in a sentence inline", () => {
    const md = [
      "| Row | Todos |",
      "| --- | --- |",
      "| One | TODO-1, TODO-2 |",
      "",
      "Blocked on TODO-3 since Monday.",
      "",
      "- TODO-4",
      "- *TODO-5*; TODO-6",
      "- TODO-7 and `code`",
    ].join("\n");
    const { container } = render(<Markdown>{md}</Markdown>);
    const alone = (ref: string) =>
      [...container.querySelectorAll(".ref-pill")].find((el) => el.textContent?.includes(ref))?.classList.contains("ref-pill-alone");
    expect(["TODO-1", "TODO-2", "TODO-4", "TODO-5", "TODO-6"].map(alone)).toEqual([true, true, true, true, true]);
    expect(["TODO-3", "TODO-7"].map(alone)).toEqual([false, false]);
  });
});

// AFK-2225. A table, a code block or a diagram wider than its box takes
// keyboard focus and is a region named for what it holds; one that fits is
// neither, so a short code block is no Tab stop.
describe("Markdown boxes that scroll on their own", () => {
  const table = [
    "| GET | 01aa1466, its life | 2c5a969f, judged, to 16:43 |",
    "|---|---|---|",
    "| `/p/[product]` (Overview) | p50 19 ms, p95 254 ms over 21 | p50 18 ms, p95 1,024 ms over 20 |",
  ].join("\n");
  const code = "```\n" + "x".repeat(150) + "\n```";
  const fence = "```mermaid\ngraph TD; A-->B\n```";

  // jsdom lays nothing out, so a box is wide where the test says it is.
  function layOut(wide: (el: HTMLElement) => boolean) {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return wide(this) ? 600 : 300;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  }
  afterEach(() => vi.restoreAllMocks());

  it("makes a wide table's wrapper a focusable region named by its header row", async () => {
    layOut((el) => el.classList.contains("table-scroll"));
    const { container } = render(<Markdown>{table}</Markdown>);
    const region = screen.getByRole("region", { name: "Table: GET, 01aa1466, its life, 2c5a969f, judged, to 16:43" });
    expect(region.tabIndex).toBe(0);
    expect(region.firstElementChild?.tagName).toBe("TABLE");
    expect(container.querySelector("table")?.getAttribute("role")).toBeNull();
    await expectAccessible(container, "Markdown wide table");
  });

  it("makes a wide code block a focusable region named Code", () => {
    layOut((el) => el.tagName === "PRE");
    render(<Markdown>{code}</Markdown>);
    const region = screen.getByRole("region", { name: "Code" });
    expect(region.tagName).toBe("PRE");
    expect(region.tabIndex).toBe(0);
  });

  it("makes a wide diagram a focusable region named Diagram", async () => {
    layOut((el) => el.classList.contains("mermaid-diagram"));
    render(<Markdown>{fence}</Markdown>);
    await vi.waitFor(() => expect(drawing.pending).toHaveLength(1));
    await act(async () => drawing.pending.shift()!.resolve({ svg: "<svg data-drawn></svg>" }));
    const region = screen.getByRole("region", { name: "Diagram" });
    expect(region.classList.contains("mermaid-diagram")).toBe(true);
    expect(region.tabIndex).toBe(0);
  });

  it("leaves a table, a code block and a diagram that fit as no region and no Tab stop", async () => {
    layOut(() => false);
    const { container } = render(<Markdown>{`${table}\n\n${code}\n\n${fence}`}</Markdown>);
    await vi.waitFor(() => expect(drawing.pending).toHaveLength(1));
    await act(async () => drawing.pending.shift()!.resolve({ svg: "<svg data-drawn></svg>" }));
    expect(screen.queryAllByRole("region")).toHaveLength(0);
    // The code block's Copy is a Tab stop of its own (AFK-10864); the boxes are none.
    expect(container.querySelectorAll("[data-scroll-region][tabindex]")).toHaveLength(0);
  });
});

// AFK-10864. Every fenced block but a mermaid fence has Copy beside it, never
// over it: the block scrolls under its own edge and Copy stays outside it.
// Copy puts the block's text on the clipboard exactly and reads Copied for two
// seconds; where the clipboard refuses it selects the block and reads
// Selected. A streaming message and a box that cuts what it holds draw none.
describe("Markdown Copy beside a fenced block", () => {
  const one = "```sh\ncat deploy/local/.state/version\n```";
  const wide = "```\npython3 -I ~/Downloads/fixture-reading.py --since 10:16 2>&1 | tee ~/fixture-reading.log && echo \"done $HOME\"\n```";
  const lines = "```\nfirst line\n  second, indented\n\nfourth\n```";
  const writeText = vi.fn<(text: string) => Promise<void>>();
  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("draws Copy beside each fenced block, outside the box that scrolls", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "PRE" && (this.textContent ?? "").length > 60 ? 600 : 300;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    const { container } = render(<Markdown>{`${one}\n\n${wide}`}</Markdown>);
    const presses = screen.getAllByRole("button", { name: "Copy code" });
    expect(presses).toHaveLength(2);
    const pres = container.querySelectorAll("pre");
    presses.forEach((press, i) => {
      expect(press.textContent).toBe("Copy");
      expect(pres[i].contains(press)).toBe(false);
      expect(pres[i].parentElement?.contains(press)).toBe(true);
    });
    // The wide one scrolls in its own box, and Copy is still its own Tab stop.
    expect(screen.getByRole("region", { name: "Code" })).toBe(pres[1]);
    await expectAccessible(container, "Markdown fenced blocks with Copy");
  });

  it("draws no Copy beside a mermaid fence", async () => {
    render(<Markdown>{"```mermaid\ngraph TD; A-->B\n```"}</Markdown>);
    await vi.waitFor(() => expect(drawing.pending).toHaveLength(1));
    await act(async () => drawing.pending.shift()!.resolve({ svg: "<svg data-drawn></svg>" }));
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
  });

  it("copies the block's text exactly, and reads Copied for two seconds", async () => {
    vi.useFakeTimers();
    render(<Markdown>{lines}</Markdown>);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy code" })));
    expect(writeText).toHaveBeenCalledWith("first line\n  second, indented\n\nfourth");
    const press = screen.getByRole("button", { name: "Copied" });
    expect(press.textContent).toBe("Copied");
    expect(screen.getByRole("status").textContent).toBe("Copied");
    act(() => vi.advanceTimersByTime(1999));
    expect(screen.getByRole("button", { name: "Copied" })).toBe(press);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("button", { name: "Copy code" }).textContent).toBe("Copy");
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("selects the block's text and reads Selected where the clipboard refuses", async () => {
    writeText.mockRejectedValue(new DOMException("Write permission denied.", "NotAllowedError"));
    const { container } = render(<Markdown>{one}</Markdown>);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy code" })));
    expect(screen.getByRole("button", { name: "Selected" }).textContent).toBe("Selected");
    expect(screen.getByRole("status").textContent).toBe("Selected");
    expect(window.getSelection()?.toString()).toBe(container.querySelector("pre")?.textContent);
    expect(window.getSelection()?.toString()).toBe("cat deploy/local/.state/version\n");
  });

  it("selects where there is no clipboard at all, as on a plain http origin", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    render(<Markdown>{one}</Markdown>);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy code" })));
    expect(screen.getByRole("button", { name: "Selected" })).toBeTruthy();
  });

  it("draws no Copy while the message streams, and Copy once it lands", () => {
    const { rerender } = render(<Markdown streaming>{one}</Markdown>);
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
    rerender(<Markdown>{one}</Markdown>);
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
  });

  it("draws no Copy where the box around it cuts what it holds", () => {
    const { rerender } = render(<Markdown copy={false}>{one}</Markdown>);
    expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
    rerender(<Markdown>{one}</Markdown>);
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
  });
});

describe("a C4 chart drawn wide (AFK-14969)", () => {
  it("reads the screen's width as no limit while a wide chart draws, and the screen's own once it ends", async () => {
    const own = window.screen.availWidth;
    render(<MermaidDiagram chart={'C4Container\n  Person(b, "B")'} wide />);
    await vi.waitFor(() => expect(drawing.pending).toHaveLength(1));
    expect(window.screen.availWidth).toBe(Number.MAX_SAFE_INTEGER);
    await act(async () => drawing.pending.shift()!.reject(new Error("refused")));
    expect(window.screen.availWidth).toBe(own);
  });

  it("keeps the limit lifted until the last of two overlapping wide draws ends, failed or not", async () => {
    const own = window.screen.availWidth;
    const ends: (() => void)[] = [];
    const draw = () => new Promise<void>((resolve) => ends.push(resolve));
    const first = withScreenUnbounded(draw);
    const second = withScreenUnbounded(() => draw().then(() => Promise.reject(new Error("refused"))));
    ends[0]();
    await first;
    expect(window.screen.availWidth).toBe(Number.MAX_SAFE_INTEGER);
    ends[1]();
    await expect(second).rejects.toThrow("refused");
    expect(window.screen.availWidth).toBe(own);
  });

  it("leaves the screen's width alone while a chart not drawn wide draws", async () => {
    const own = window.screen.availWidth;
    render(<MermaidDiagram chart={'C4Container\n  Person(b, "B")'} />);
    await vi.waitFor(() => expect(drawing.pending).toHaveLength(1));
    expect(window.screen.availWidth).toBe(own);
    await act(async () => drawing.pending.shift()!.resolve({ svg: "<svg></svg>" }));
  });
});
