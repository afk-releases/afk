// @vitest-environment jsdom
//
// AFK-1835. A ref in prose is a pill holding the icon for what it names: its
// slot is kept empty until the page knows, every kind wears its own icon in
// its own colour, and a ref that names nothing, or nothing the reader can
// see, drops the slot. One request answers every ref a page draws in a tick.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefKind } from "@/lib/domain/journeys";
import Markdown from "./Markdown";
import { RefPrefixProvider } from "./RefPrefixProvider";
import { RefKindsProvider, refKindCache } from "./RefKindsProvider";
import RefIcon, { refKindWord } from "./RefIcon";

vi.mock("@/lib/live-client", () => ({ useLive: () => true }));

const at = { kind: "product" as const, id: "p1" };
const KINDS: Record<string, RefKind> = {
  "AFK-1": { names: "todo", kind: "defect", hold: null, productId: "p1" },
  "AFK-2": { names: "todo", kind: null, hold: null, productId: "p1" },
  "AFK-3": { names: "todo", kind: "proof", hold: "ask", productId: "p1" },
  "AFK-4": { names: "todo", kind: "feature", hold: "trust", productId: "p1", amends: "ops_manager" },
  "AFK-5": { names: "epic", colour: "teal", productId: "p1" },
  "AFK-6": { names: "exploration", scope: at },
  "AFK-7": { names: "role", role: "ops_manager", scope: at },
  "AFK-8": { names: "pass", pass: "ux", scope: at },
};

let fetches: string[] = [];
let answer: (refs: string[]) => Record<string, RefKind> = (refs) => Object.fromEntries(refs.flatMap((r) => (KINDS[r] ? [[r, KINDS[r]]] : [])));

beforeEach(() => {
  fetches = [];
  vi.stubGlobal("fetch", async (url: string) => {
    fetches.push(url);
    const refs = new URL(url, "http://x").searchParams.get("refs")!.split(",");
    return new Response(JSON.stringify({ refs: answer(refs) }), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function page(text: string) {
  return render(
    <RefPrefixProvider seed={["AFK"]}>
      <RefKindsProvider>
        <Markdown>{text}</Markdown>
      </RefKindsProvider>
    </RefPrefixProvider>,
  );
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const pill = (c: HTMLElement, ref: string) => [...c.querySelectorAll("a.ref-pill")].find((a) => a.textContent === ref)!;

describe("a ref in prose", () => {
  it("is a pill that keeps an empty slot for its icon until the kind is known", async () => {
    const { container } = page("See AFK-1.");
    const slot = pill(container, "AFK-1").querySelector(".ref-icon")!;
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.children).toHaveLength(0);
    await settle();
    const icon = pill(container, "AFK-1").querySelector(".ref-icon")!;
    expect(icon.getAttribute("aria-label")).toBe("Defect");
    expect(icon.querySelector("svg")?.getAttribute("class")).toContain("text-kind-defect");
  });

  it("wears each kind's icon in its colour, in one request for the whole page", async () => {
    const { container } = page(Object.keys(KINDS).join(", ") + ", AFK-9.");
    await settle();
    expect(fetches).toEqual(["/api/refs?refs=AFK-1,AFK-2,AFK-3,AFK-4,AFK-5,AFK-6,AFK-7,AFK-8,AFK-9"]);
    const look = (ref: string) => {
      const icon = pill(container, ref).querySelector(".ref-icon");
      return icon && { word: icon.getAttribute("aria-label"), classes: `${icon.getAttribute("class")} ${icon.querySelector("svg")?.getAttribute("class")}` };
    };
    expect(look("AFK-1")).toMatchObject({ word: "Defect", classes: expect.stringContaining("text-kind-defect") });
    expect(look("AFK-2")).toMatchObject({ word: "No kind yet", classes: expect.stringContaining("text-muted-foreground") });
    expect(look("AFK-3")).toMatchObject({ word: "Ask", classes: expect.stringContaining("lucide-list-checks") });
    expect(look("AFK-3")!.classes).toContain("text-kind-proof");
    expect(look("AFK-4")).toMatchObject({ word: "Ops policy amendment", classes: expect.stringContaining("text-pill-yellow") });
    expect(look("AFK-5")).toMatchObject({ word: "Epic", classes: expect.stringContaining("bg-pill-teal") });
    expect(look("AFK-5")!.classes).toContain("lucide-layers");
    expect(look("AFK-6")).toMatchObject({ word: "Exploration", classes: expect.stringContaining("lucide-compass") });
    expect(look("AFK-7")).toMatchObject({ word: "Ops manager", classes: expect.stringContaining("lucide-user-round") });
    expect(look("AFK-8")).toMatchObject({ word: "UX pass", classes: expect.stringContaining("text-foreground") });
    // Names nothing, or nothing the reader can see: the slot goes, the pill stays.
    expect(look("AFK-9")).toBeNull();
    expect(pill(container, "AFK-9").getAttribute("href")).toBe("/todos/AFK-9");
  });
});

describe("the ref kind cache", () => {
  it("splits a batch larger than one request takes", async () => {
    const asked: string[][] = [];
    const cache = refKindCache(async (refs) => (asked.push(refs), {}));
    for (let i = 1; i <= 150; i++) cache.watch(`AFK-${i}`, () => {});
    await new Promise((r) => setTimeout(r, 5));
    expect(asked.map((a) => a.length)).toEqual([100, 50]);
  });

  it("asks again on a nudge for the refs still drawn, and forgets the rest", async () => {
    const asked: string[][] = [];
    let colour: "teal" | "red" = "teal";
    const cache = refKindCache(async (refs) => (asked.push(refs), Object.fromEntries(refs.map((r) => [r, { names: "epic", colour, productId: "p1" } as RefKind]))));
    const heard: string[] = [];
    cache.watch("AFK-5", () => heard.push("AFK-5"));
    const gone = cache.watch("AFK-6", () => heard.push("AFK-6"));
    await new Promise((r) => setTimeout(r, 5));
    gone();
    colour = "red";
    cache.refresh();
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual([["AFK-5", "AFK-6"], ["AFK-5"]]);
    expect(cache.get("AFK-5")).toMatchObject({ colour: "red" });
    expect(cache.get("AFK-6")).toBeUndefined();
    expect(heard).toEqual(["AFK-5", "AFK-6", "AFK-5"]);
  });

  it("asks again in the requests it first asked in, so a page polls no new URL (AFK-9229)", async () => {
    const asked: string[][] = [];
    const cache = refKindCache(async (refs) => (asked.push(refs), {}));
    // Rows drawn a tick apart, as a list's are, ask in two requests that a sorted batch of all of them would split elsewhere.
    for (const n of [30, 40]) cache.watch(`AFK-${n}`, () => {});
    await new Promise((r) => setTimeout(r, 5));
    for (const n of [10, 20]) cache.watch(`AFK-${n}`, () => {});
    await new Promise((r) => setTimeout(r, 5));
    const gone = cache.watch("AFK-50", () => {});
    await new Promise((r) => setTimeout(r, 5));
    gone();
    cache.refresh();
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual([["AFK-30", "AFK-40"], ["AFK-10", "AFK-20"], ["AFK-50"], ["AFK-30", "AFK-40"], ["AFK-10", "AFK-20"]]);
  });

  it("keeps what a ref showed when the read fails", async () => {
    let fail = false;
    const cache = refKindCache(async () => {
      if (fail) throw new Error("down");
      return { "AFK-1": KINDS["AFK-1"] };
    });
    cache.watch("AFK-1", () => {});
    await new Promise((r) => setTimeout(r, 5));
    fail = true;
    cache.refresh();
    await new Promise((r) => setTimeout(r, 5));
    expect(cache.get("AFK-1")).toEqual(KINDS["AFK-1"]);
  });
});

describe("RefIcon", () => {
  it("names every kind in words", () => {
    expect(Object.values(KINDS).map(refKindWord)).toEqual(["Defect", "No kind yet", "Ask", "Ops policy amendment", "Epic", "Exploration", "Ops manager", "UX pass"]);
  });

  it("draws a journey's ref with the Route mark, in the text colour (AFK-1850)", () => {
    const kind: RefKind = { names: "journey", productId: "p1" };
    expect(refKindWord(kind)).toBe("Journey");
    const { container } = render(<RefIcon kind={kind} />);
    expect(container.querySelector("[role=img]")!.getAttribute("aria-label")).toBe("Journey");
    expect(container.querySelector("svg")!.getAttribute("class")).toContain("lucide-route");
    expect(container.querySelector("svg")!.getAttribute("class")).toContain("text-foreground");
  });

  const TRUST: RefKind = { names: "todo", kind: null, hold: "trust", productId: "p1" };

  it.each([
    [{ amends: "ops_manager" }, "Ops policy amendment"],
    [{ amends: "security_lead" }, "Security standard amendment"],
    [{ amends: "tech_lead" }, "Quality register amendment"],
    [{ amends: "delivery_lead" }, "Balance standard amendment"],
    [{ amends: "architect" }, "Architecture change"],
    // An ops manager's on an unmanaged product amends its Working agreement.
    [{ amends: "ops_manager", agreement: true }, "Working agreement amendment"],
    // No document, as from a release before or a trust todo with no amendment yet.
    [{}, "Amendment"],
  ] as const)("names a trust todo by the document its amendment edits, as its Inbox subject does: %o (AFK-11181)", (amends, word) => {
    expect(refKindWord({ ...TRUST, ...amends })).toBe(word);
  });

  it("says a trust todo's document on its icon's label and hover (AFK-11181)", () => {
    const { container } = render(<RefIcon kind={{ ...TRUST, amends: "security_lead" }} />);
    const box = container.querySelector("[role=img]")!;
    expect([box.getAttribute("aria-label"), box.getAttribute("title")]).toEqual(["Security standard amendment", "Security standard amendment"]);
  });

  it("draws a held todo grey beside its epic's pill, muted (AFK-1837)", () => {
    for (const ref of ["AFK-3", "AFK-4"]) {
      const { container } = render(<RefIcon kind={KINDS[ref]} muted />);
      const svg = container.querySelector("svg")!;
      expect(svg.getAttribute("class")).toContain("text-muted-foreground");
      cleanup();
    }
  });

  it("is an inline-block that clips, so its baseline is its bottom edge", () => {
    const { container } = render(<RefIcon kind={KINDS["AFK-5"]} />);
    const box = container.firstElementChild!;
    expect(box.getAttribute("class")).toMatch(/\binline-block\b.*\boverflow-hidden\b/);
  });

  it("draws a kind a later release wrote as no kind, rather than throwing", () => {
    // A tab open across an install reads the new release's answers (rule 2.5).
    const later = { names: "todo", kind: "chore", hold: null, productId: "p1" } as unknown as RefKind;
    expect(refKindWord(later)).toBe("No kind yet");
    const { container } = render(<RefIcon kind={later} />);
    expect(container.querySelector("svg")!.getAttribute("class")).toContain("text-muted-foreground");
  });
});

describe("a linked todo's ref (AFK-2655)", () => {
  it("wears a Ticket, or a Shield where its issue went by the confidential route, and says which", () => {
    const issue: RefKind = { names: "todo", kind: null, hold: "issue", productId: "p1" };
    const restricted: RefKind = { ...issue, restricted: true };
    const ticket = render(<RefIcon kind={issue} />).container;
    expect(ticket.querySelector("svg.lucide-ticket")).toBeTruthy();
    expect(ticket.querySelector("svg")!.getAttribute("class")).toContain("text-info");
    expect(refKindWord(issue)).toBe("Issue with another team");
    cleanup();
    const shield = render(<RefIcon kind={restricted} />).container;
    expect(shield.querySelector("svg.lucide-shield")).toBeTruthy();
    expect(refKindWord(restricted)).toBe("Restricted issue with another team");
    expect(shield.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Restricted issue with another team");
  });
});

describe("a click op's ref (AFK-10219)", () => {
  it("wears MousePointerClick in the ask's teal, and says Click op, where an ask carries one", () => {
    const clickOp: RefKind = { names: "todo", kind: null, hold: "ask", productId: "p1", clickOp: true };
    const drawn = render(<RefIcon kind={clickOp} />).container;
    expect(drawn.querySelector("svg.lucide-mouse-pointer-click")).toBeTruthy();
    expect(drawn.querySelector("svg")!.getAttribute("class")).toContain("text-kind-proof");
    expect(refKindWord(clickOp)).toBe("Click op");
    expect(refKindWord({ names: "todo", kind: null, hold: "ask", productId: "p1" })).toBe("Ask");
  });
});
