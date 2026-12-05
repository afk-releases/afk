// @vitest-environment jsdom
//
// AFK-845. Every frame afk puts a design in is `sandbox="allow-scripts"`
// with `referrerpolicy="no-referrer"` and nothing more, and no page of afk's
// listens to a design's frame. The browser test
// (`lib/design-origin.browser.test.ts`) proves those rules hold against a
// hostile page, but only where browsers are installed, so the lander's
// container pins them here: a change that loosens a frame fails the suite.
// A board's frame on afk's own pages is `inert` beside those two, so focus
// and a screen reader stay out of it (AFK-13188).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignPageData } from "@/lib/design-page";
import { sharePage } from "@/lib/design-pages";
import DesignView from "./DesignView";
import { stubViewport } from "./test-viewport";
import { expectAccessible } from "./test-a11y";
import { usePathnameOfLocation, watchHistory } from "./test-location";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => usePathnameOfLocation() }));
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));

const data: DesignPageData = {
  id: "d1",
  title: "Planner",
  version: 2,
  latest: 2,
  versions: [
    { version: 2, note: "b", createdAt: "2026-10-13T00:00:00.000Z" },
    { version: 1, note: "a", createdAt: "2026-10-12T00:00:00.000Z" },
  ],
  note: "b",
  manifest: {
    title: "Planner",
    boards: [
      { file: "desk.html", title: "Desk", frame: "desk", w: 1280, h: 800 },
      { file: "screens/phone.html", title: "Phone", frame: "phone", w: 390, h: 844 },
    ],
    notes: [{ text: "general" }, { board: "desk.html", text: "on desk" }],
  },
  base: "https://host.example.ts.net:8443/d/TOKEN/",
  parent: { href: "/todos/AFK-1", label: "AFK-1" },
  owner: { label: "Draw it", ref: "AFK-1", href: "/todos/AFK-1" },
  drawnBy: { title: "Do AFK-1", href: "/sessions/s1" },
  scope: null,
  pdf: null,
};

/** Exactly the two attributes the plan names, no other sandbox token, and `inert` (AFK-13188). */
function expectLockedDown(frames: HTMLIFrameElement[]) {
  expect(frames.length).toBeGreaterThan(0);
  for (const f of frames) {
    expect(f.getAttribute("sandbox")).toBe("allow-scripts");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(f.hasAttribute("inert")).toBe(true);
    expect(f.src.startsWith(data.base!)).toBe(true);
    expect(f.hasAttribute("allow")).toBe(false);
    expect(f.hasAttribute("srcdoc")).toBe(false);
  }
}

describe("afk's frames for a design", () => {
  let listeners: string[];
  beforeEach(() => {
    stubViewport();
    listeners = [];
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((type: string, ...rest: unknown[]) => {
      listeners.push(type);
      return (add as (t: string, ...r: unknown[]) => void)(type, ...rest);
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<DesignView data={data} />);
    await expectAccessible(document.body, "DesignView");
  });

  it("puts every board of the design page in a locked-down frame, and listens for no message", () => {
    const { container } = render(<DesignView data={data} />);
    const frames = [...container.querySelectorAll("iframe")];
    expect(frames.map((f) => f.src)).toEqual([`${data.base}desk.html`, `${data.base}screens/phone.html`]);
    expectLockedDown(frames);
    expect(listeners).not.toContain("message");
  });

  it("offers Download PDF beside Share… only where the version has its PDF (AFK-973)", () => {
    const { container, rerender } = render(<DesignView data={data} />);
    expect(container.querySelector("a[download]")).toBeNull();
    rerender(<DesignView data={{ ...data, pdf: "/api/designs/d1/pdf/2" }} />);
    const link = container.querySelector<HTMLAnchorElement>("a[download]")!;
    expect(link.getAttribute("href")).toBe("/api/designs/d1/pdf/2");
    expect(link.textContent).toBe("Download PDF");
    expect(link.nextElementSibling?.textContent).toBe("Share…");
  });

  // AFK-11927: one document, every board drawn at every width, each in a
  // section whose id is its file, which the Boards list links to.
  it("draws every board in its frame at every width, desk boards included, with no outline in its place", () => {
    const { container } = render(<DesignView data={data} />);
    const frames = [...container.querySelectorAll("iframe")];
    expect(frames.map((f) => f.src)).toEqual([`${data.base}desk.html`, `${data.base}screens/phone.html`]);
    expectLockedDown(frames);
    expect(container.textContent).not.toContain("Open at");
  });

  it("loads every board's frame lazily", () => {
    const { container } = render(<DesignView data={data} />);
    const frames = [...container.querySelectorAll("iframe")];
    expect(frames.map((f) => f.getAttribute("loading"))).toEqual(["lazy", "lazy"]);
  });

  it("gives each board's section its file as its id, and lists the boards in order linking to them", () => {
    const { container } = render(<DesignView data={data} />);
    const sections = [...container.querySelectorAll("section")];
    expect(sections.map((s) => s.id)).toEqual(["desk.html", "screens/phone.html"]);
    const rows = [...container.querySelectorAll("nav ol a")];
    expect(rows.map((a) => [a.getAttribute("href"), a.textContent])).toEqual([
      ["#desk.html", "1Desk1280 × 800"],
      ["#screens/phone.html", "2Phone390 × 844"],
    ]);
    // Each board's notes under its frame, its title plain, and Full screen in its heading row.
    const desk = sections[0];
    expect(desk.querySelector("iframe")!.compareDocumentPosition(desk.querySelector(".design-note")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(desk.querySelector("h2")!.textContent).toBe("Desk");
    expect(desk.querySelector("h2 a")).toBeNull();
    expect(desk.querySelector("button[aria-label='Full screen: Desk']")).toBeTruthy();
  });

  it("stands each fitted board at its final height from the first render, never past its real size", () => {
    const { container } = render(<DesignView data={data} />);
    const stages = [...container.querySelectorAll("iframe")].map((f) => f.parentElement!);
    expect(stages.map((s) => [s.style.aspectRatio, s.style.maxWidth])).toEqual([
      ["1280 / 800", "1280px"],
      ["390 / 844", "390px"],
    ]);
  });

  it("frames the share page's boards the same way, and the page runs no inline script", () => {
    const doc = new DOMParser().parseFromString(
      sharePage({ designId: "d1", version: 2, manifest: data.manifest, note: "", sessionId: null, createdAt: "", files: [] }, "TOKEN"),
      "text/html",
    );
    const frames = [...doc.querySelectorAll("iframe")];
    expect(frames.length).toBe(2);
    for (const f of frames) {
      expect(f.getAttribute("sandbox")).toBe("allow-scripts");
      expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(f.getAttribute("src")).toMatch(/^\/d\/TOKEN\//);
    }
    expect([...doc.querySelectorAll("script")].map((s) => s.getAttribute("src"))).toEqual(["/share.js"]);
  });
});

// AFK-11930: the frame in a board full screen is locked down too. The view's
// own behaviour is BoardFullScreen.test.tsx's.
describe("a board full screen's frame", () => {
  let unwatch: () => void;
  beforeEach(() => {
    window.history.replaceState(null, "", "/designs/d1?v=2");
    unwatch = watchHistory();
  });
  afterEach(() => {
    unwatch();
    cleanup();
    vi.restoreAllMocks();
  });

  it("puts the board in a locked-down frame, and listens for no message", () => {
    stubViewport();
    const listeners: string[] = [];
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((type: string, ...rest: unknown[]) => {
      listeners.push(type);
      return (add as (t: string, ...r: unknown[]) => void)(type, ...rest);
    });
    render(<DesignView data={data} />);
    fireEvent.click(screen.getByRole("button", { name: "Full screen: Desk" }));
    const frames = [...screen.getByRole("dialog").querySelectorAll("iframe")];
    expect(frames.map((f) => f.src)).toEqual([`${data.base}desk.html`]);
    expectLockedDown(frames);
    expect(listeners).not.toContain("message");
  });
});
