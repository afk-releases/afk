// @vitest-environment jsdom
//
// AFK-845. Every frame afk puts a design in is `sandbox="allow-scripts"`
// with `referrerpolicy="no-referrer"` and nothing more, and no page of afk's
// listens to a design's frame. The browser test
// (`lib/design-origin.browser.test.ts`) proves those rules hold against a
// hostile page, but only where browsers are installed, so the lander's
// container pins them here: a change that loosens a frame fails the suite.

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignPageData } from "@/lib/design-page";
import { sharePage } from "@/lib/design-pages";
import DesignBoardAlone from "./DesignBoardAlone";
import DesignView from "./DesignView";
import { stubViewport } from "./test-viewport";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));
let phone = false;
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone }));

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

/** Exactly the two attributes the plan names, and no other sandbox token. */
function expectLockedDown(frames: HTMLIFrameElement[]) {
  expect(frames.length).toBeGreaterThan(0);
  for (const f of frames) {
    expect(f.getAttribute("sandbox")).toBe("allow-scripts");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(f.src.startsWith(data.base!)).toBe(true);
    expect(f.hasAttribute("allow")).toBe(false);
    expect(f.hasAttribute("srcdoc")).toBe(false);
  }
}

describe("afk's frames for a design", () => {
  let listeners: string[];
  beforeEach(() => {
    stubViewport();
    phone = false;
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

  it("shows a desk board as its silhouette on a phone, and a phone board in its frame", () => {
    phone = true;
    const { container } = render(<DesignView data={data} />);
    const frames = [...container.querySelectorAll("iframe")];
    expect(frames.map((f) => f.src)).toEqual([`${data.base}screens/phone.html`]);
    expectLockedDown(frames);
    const links = [...container.querySelectorAll('a[href="/designs/d1/boards/desk.html?v=2"]')].map((a) => a.textContent);
    expect(links).toEqual(["Desk", "Open at 1280 × 800"]);
  });

  it("puts a board alone in a locked-down frame at its real size", () => {
    const { container } = render(<DesignBoardAlone data={data} board={data.manifest.boards[0]} />);
    const frames = [...container.querySelectorAll("iframe")];
    expectLockedDown(frames);
    expect(frames[0].width).toBe("1280");
    expect(listeners).not.toContain("message");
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
