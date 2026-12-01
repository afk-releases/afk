// @vitest-environment jsdom
//
// AFK-1839. A string afk wrote or a person typed keeps every character as
// given, with only its refs turned into the pill prose wears: linked with its
// card, or unlinked inside a row that navigates. A peer's name, and a ref
// under a prefix nobody chose, stay plain.

import type { ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefKind } from "@/lib/domain/journeys";
import Markdown from "./Markdown";
import RefText from "./RefText";
import { RefPrefixProvider } from "./RefPrefixProvider";
import { RefKindsProvider } from "./RefKindsProvider";

vi.mock("@/lib/live-client", () => ({ useLive: () => true }));

const KINDS: Record<string, RefKind> = {
  "AFK-1": { names: "todo", kind: "defect", hold: null, productId: "p1" },
  "AFK-2": { names: "exploration", scope: { kind: "product", id: "p1" } },
};

beforeEach(() => {
  vi.stubGlobal("fetch", async (url: string) => {
    const refs = new URL(url, "http://x").searchParams.get("refs")!.split(",");
    return new Response(JSON.stringify({ refs: Object.fromEntries(refs.flatMap((r) => (KINDS[r] ? [[r, KINDS[r]]] : []))) }), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function draw(node: ReactNode) {
  return render(
    <RefPrefixProvider seed={["AFK"]}>
      <RefKindsProvider>
        <div>{node}</div>
      </RefKindsProvider>
    </RefPrefixProvider>,
  );
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const pills = (c: HTMLElement) => [...c.querySelectorAll(".ref-pill")];

describe("RefText", () => {
  it("draws a string with no refs exactly as given", () => {
    const { container } = draw(<RefText text="waiting for room in its cell" />);
    expect(container.textContent).toBe("waiting for room in its cell");
    expect(pills(container)).toHaveLength(0);
  });

  it("draws nothing for no string", () => {
    const { container } = draw(<RefText text={null} />);
    expect(container.firstElementChild!.childNodes).toHaveLength(0);
  });

  it("turns each of several refs into a linked pill and keeps every other character", async () => {
    const text = "AFK-1 asks you first · held for AFK-2,  then AFK-1 again.";
    const { container } = draw(<RefText text={text} />);
    await settle();
    expect(container.textContent).toBe(text);
    const found = pills(container);
    expect(found.map((p) => [p.tagName, p.textContent, p.getAttribute("href")])).toEqual([
      ["A", "AFK-1", "/todos/AFK-1"],
      ["A", "AFK-2", "/todos/AFK-2"],
      ["A", "AFK-1", "/todos/AFK-1"],
    ]);
    expect(found[0].querySelector(".ref-icon")!.getAttribute("aria-label")).toBe("Defect");
    expect(found[1].querySelector(".ref-icon")!.getAttribute("aria-label")).toBe("Exploration");
  });

  it("keeps a person's words as typed, the ref's own casing included", () => {
    const text = "can you look at afk-1 before   lunch?\nthanks";
    const { container } = draw(<RefText text={text} />);
    expect(container.textContent).toBe(text);
    expect(pills(container).map((p) => p.textContent)).toEqual(["afk-1"]);
    expect(pills(container)[0].getAttribute("href")).toBe("/todos/AFK-1");
  });

  it("leaves a ref under a prefix nobody chose as plain text", () => {
    const { container } = draw(<RefText text="see FOO-12 and UTF-8" />);
    expect(container.textContent).toBe("see FOO-12 and UTF-8");
    expect(pills(container)).toHaveLength(0);
  });

  it("leaves a peer's name plain, and still links a ref after a slash that isn't one", () => {
    const { container } = draw(<RefText text="afk/explore/AFK-2 and dev-2393/afk/do/AFK-1 split AFK-1/AFK-2 on s/AFK-1/x" />);
    expect(pills(container).map((p) => p.textContent)).toEqual(["AFK-1", "AFK-2", "AFK-1"]);
    expect(container.textContent).toContain("afk/explore/AFK-2 and dev-2393/afk/do/AFK-1 split");
  });

  it("draws an unlinked pill inside a row that navigates: its icon, no link of its own", async () => {
    const { container } = draw(<RefText linked={false} text="waiting on AFK-1" />);
    await settle();
    expect(container.querySelector("a")).toBeNull();
    const [p] = pills(container);
    expect(p.tagName).toBe("SPAN");
    expect(p.textContent).toBe("AFK-1");
    expect(p.querySelector(".ref-icon")!.getAttribute("aria-label")).toBe("Defect");
  });
});

describe("a peer's name in prose", () => {
  it("stays plain in Markdown too", () => {
    const { container } = draw(<Markdown>{"Ask afk/explore/AFK-2 about AFK-1."}</Markdown>);
    expect(pills(container).map((p) => p.textContent)).toEqual(["AFK-1"]);
  });
});
