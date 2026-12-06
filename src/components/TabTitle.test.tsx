// @vitest-environment jsdom
//
// AFK-13313. afk names the tab with a `<title>` of its own, first in the
// head. A `<title>` React hydrates takes the first `<title>` in the document
// that isn't React's own, and writes its text into it from then on. Where the
// page's metadata hydrated after afk had named the tab, as on a design's
// page, React took afk's and wrote the server's "afk" into it, so the tab
// read "afk". afk's carries `itemprop`, which React leaves alone.

import { act, cleanup, render } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import TabTitle from "./TabTitle";

vi.mock("next/navigation", () => ({ usePathname: () => "/designs/d1" }));

/** Lets the head's observer put afk's title back ahead of one React inserted. */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

afterEach(() => {
  cleanup();
  for (const t of document.head.querySelectorAll("title")) t.remove();
});

describe("afk's tab title beside a metadata title React hydrates late", () => {
  it("keeps the page's name where React hydrates the server's title after afk named the tab", async () => {
    // The server's title, there on first paint.
    const server = document.createElement("title");
    server.textContent = "afk";
    document.head.append(server);
    render(<TabTitle name="Fixture design" />);
    expect(document.title).toBe("Fixture design");

    // Next's metadata, hydrated once afk has named the tab.
    const host = document.createElement("div");
    document.body.append(host);
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(host, <title>afk</title>);
    });
    // The metadata's next render, as Next's after a page's metadata resolves, writes into whichever title React holds.
    await act(async () => root!.render(<title>afk · resolved</title>));
    await settle();

    expect(document.title).toBe("Fixture design");
    const ours = document.head.querySelector("title[data-afk-tab]")!;
    expect(ours.textContent).toBe("Fixture design");
    expect(document.head.querySelector("title")).toBe(ours);
    // React keeps a title of its own, never afk's: one it held, it would write the server's name into in a browser.
    expect(Object.keys(ours).filter((k) => k.startsWith("__react"))).toEqual([]);
    await act(async () => root!.unmount());
    host.remove();
  });
});
