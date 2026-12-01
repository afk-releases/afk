// @vitest-environment jsdom
//
// AFK-1838, AFK-1836. A ref drawn by hand in a row, a link or a header wears
// the icon for what it names: a chip unless its row already says it, a
// byline's filer in place of the asterisk, a reference row's todo or epic in
// place of the generic glyph, and a needs mark after its arrow. The slot is
// kept while the page asks, and a ref the reader can't see drops it.

import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefKind } from "@/lib/domain/journeys";
import type { ReferenceRow } from "@/lib/domain/references";
import { RefKindsProvider } from "./RefKindsProvider";
import RefChip, { ChipIcon } from "./RefChip";
import NeedsMark from "./NeedsMark";
import FiledBy from "./FiledBy";
import { RefPrefixProvider } from "./RefPrefixProvider";
import { Section } from "./ReferenceRow";

vi.mock("@/lib/live-client", () => ({ useLive: () => true }));

const KINDS: Record<string, RefKind> = {
  "FIX-1": { names: "todo", kind: "defect", hold: null, productId: "p1" },
  "FIX-2": { names: "epic", colour: "teal", productId: "p1" },
  "FIX-3": { names: "todo", kind: "proof", hold: "ask", productId: "p1" },
};

let answering = true;
beforeEach(() => {
  answering = true;
  vi.stubGlobal("fetch", async (url: string) => {
    const refs = new URL(url, "http://x").searchParams.get("refs")!.split(",");
    if (!answering) return new Promise<Response>(() => {});
    return new Response(JSON.stringify({ refs: Object.fromEntries(refs.flatMap((r) => (KINDS[r] ? [[r, KINDS[r]]] : []))) }), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const draw = (node: ReactNode) =>
  render(
    <RefPrefixProvider seed={["FIX"]}>
      <RefKindsProvider>{node}</RefKindsProvider>
    </RefPrefixProvider>,
  );
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

describe("RefChip", () => {
  // AFK-1836: on by default, off where the row already says it.
  it("draws no icon with `icon={false}`, nor a slot for one", async () => {
    const { container } = draw(<RefChip refId="FIX-1" icon={false} />);
    await settle();
    expect(container.textContent).toBe("FIX-1");
    expect(container.querySelector('[role="img"]')).toBeNull();
    expect(container.querySelector(".ref-icon")).toBeNull();
  });

  it("keeps an empty slot while it asks, then leads with the kind", async () => {
    answering = false;
    const { container } = draw(<RefChip refId="FIX-1" />);
    expect(container.querySelector("span.ref-icon")).not.toBeNull();
    expect(container.querySelector('[role="img"]')).toBeNull();
    cleanup();
    answering = true;
    const again = draw(<RefChip refId="FIX-1" />);
    await settle();
    expect(again.getByRole("img", { name: "Defect" })).toBeTruthy();
    expect(again.container.textContent).toBe("FIX-1");
  });

  it("drops the slot for a ref that names nothing the reader can see", async () => {
    const { container } = draw(<RefChip refId="FIX-404" />);
    await settle();
    expect(container.querySelector(".ref-icon")).toBeNull();
    expect(container.textContent).toBe("FIX-404");
  });
});

describe("ChipIcon", () => {
  // AFK-2571: a bare ChipIcon sits in its ref's flow, as a chip's icon does,
  // never centred in a flex row, so no caller has to ask for it.
  it("given no className, takes the chip's in-flow rule, while it asks and once it knows", async () => {
    answering = false;
    const asking = draw(<ChipIcon refId="FIX-1" />);
    expect(asking.container.querySelector("span.ref-icon")!.className).toContain("ref-icon-inline");
    cleanup();
    answering = true;
    const { getByRole } = draw(<ChipIcon refId="FIX-1" />);
    await settle();
    const icon = getByRole("img", { name: "Defect" });
    expect(icon.className).toContain("ref-icon-inline");
    expect(icon.className).toContain("[--ref-icon-size:14px]");
  });
});

function ref(kind: ReferenceRow["kind"], token: string, over: Partial<ReferenceRow> = {}): ReferenceRow {
  return { kind, id: `${kind}:${token}`, token, title: `A ${kind}`, meta: "", href: "/x", external: false, ...over } as ReferenceRow;
}

describe("ReferenceRow", () => {
  it("leads a todo's and an epic's row with the ref's icon in place of the generic glyph", async () => {
    const { getByRole, container } = draw(
      <Section label="Needs" rows={[ref("todo", "FIX-1"), ref("epic", "FIX-2"), ref("todo", "FIX-3")]} />,
    );
    await settle();
    expect(getByRole("img", { name: "Defect" })).toBeTruthy();
    expect(getByRole("img", { name: "Epic" })).toBeTruthy();
    expect(getByRole("img", { name: "Ask" })).toBeTruthy();
    // No lucide ListTodo or Layers left beside them.
    expect(container.querySelector("svg.lucide-list-todo")).toBeNull();
    expect(container.querySelector("a > span > svg.lucide-layers")).toBeNull();
  });

  it("keeps the generic glyph for a ref nothing answers, and theirs for a document, a commit and a session", async () => {
    const { container } = draw(
      <Section
        label="Mentioned in"
        rows={[ref("todo", "FIX-404"), ref("doc", ""), ref("commit", "abc1234"), ref("session", "do")]}
      />,
    );
    await settle();
    expect(container.querySelector("svg.lucide-list-todo")).not.toBeNull();
    expect(container.querySelector("svg.lucide-file-text")).not.toBeNull();
    expect(container.querySelector("svg.lucide-git-commit-horizontal")).not.toBeNull();
    expect(container.querySelector("svg.lucide-message-square")).not.toBeNull();
    expect(container.querySelector('[role="img"]')).toBeNull();
  });
});

describe("NeedsMark", () => {
  const need = (r: string) => ({ ref: r, state: "open" as const, outcome: null, productId: "p1" });

  it("keeps its arrow, then the need's ref with its icon, then the count", async () => {
    const { getByRole, getByLabelText, container } = draw(<NeedsMark unmet={[need("FIX-1"), need("FIX-3")]} />);
    await settle();
    expect(getByLabelText("Needs")).toBeTruthy();
    expect(getByRole("img", { name: "Defect" })).toBeTruthy();
    expect(container.textContent).toBe("FIX-1+1");
  });

  it("names a need the reader can't see as elsewhere, with no icon", async () => {
    const { container } = draw(<NeedsMark unmet={[{ ...need("FIX-9"), hidden: true }]} />);
    await settle();
    expect(container.textContent).toBe("elsewhere");
    expect(container.querySelector(".ref-icon")).toBeNull();
  });
});

describe("FiledBy", () => {
  const session = { sessionId: "s1", title: "Its work", href: "/sessions/s1", scope: { kind: "product" as const, id: "p1" } };

  it("names a Do by its todo's ref, in the pill with the todo's icon, and no asterisk", async () => {
    const { container, getByRole } = draw(<FiledBy creator="agent" filedBy={{ ...session, ref: null, todoRef: "FIX-1" }} />);
    await settle();
    expect(getByRole("img", { name: "Defect" })).toBeTruthy();
    expect(container.querySelector(".ref-pill")?.textContent).toBe("FIX-1");
    expect(container.querySelector("a")?.getAttribute("title")).toBe("FIX-1 · Its work — click to open");
    expect(container.textContent).toBe("filed by FIX-1Its work");
    expect(container.querySelector("svg:not(.ref-icon svg)")).toBeNull();
  });

  it("keeps the asterisk for a session with no ref to wear", async () => {
    const { container } = draw(<FiledBy creator="agent" filedBy={{ ...session, ref: null }} />);
    await settle();
    expect(container.querySelector(".ref-pill")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toBe("filed by Its work");
  });
});
