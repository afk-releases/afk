// @vitest-environment jsdom
//
// AFK-1974. A document's History on screen: the Document and History tabs,
// the list of versions, the diff of the one picked, and Read this version.

import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { format } from "date-fns/format";
import type { DocHistoryPage, DocHistoryRow, DocVersionView, DocWithWriter } from "@/lib/domain/documents";

let params: Record<string, string> = {};
// How each write to the URL went: a push Back undoes, or a replace.
let modes: (string | undefined)[] = [];
const reads: Record<string, unknown> = {};

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => ({ data: reads[endpoint] ?? null, missing: false, refresh: () => {} }),
  useUrlState: (key: string, fallback: string | null) => {
    const [v, set] = useState<string | null>(params[key] ?? fallback);
    return [v, (next: string | null, mode?: string) => {
      modes.push(mode);
      if (next === null) delete params[key];
      else params[key] = next;
      set(next);
    }];
  },
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(params),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/p/afk/docs",
}));

const { DocTabs } = await import("./DocHistory");
const { expectAccessible } = await import("./test-a11y");

const doc: DocWithWriter = {
  id: "d1",
  productId: "p1",
  clientId: null,
  todoId: null,
  sessionId: null,
  roleJob: "ops_manager",
  creatorSessionId: null,
  record: false,
  plan: false,
  artefact: false,
  title: "Ops policy",
  description: "",
  folder: "",
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-23T00:09:00.000Z",
  acceptedAt: "2026-10-23T00:09:00.000Z",
  content: "The latest text.",
  writtenBy: null,
};

const writer = { ref: null, todoRef: "AFK-1901", sessionId: "s1", title: "Message for AFK-1809", href: "/sessions/s1", scope: null };
const row = (version: number, kind: string, extra: Partial<DocHistoryRow> = {}): DocHistoryRow => ({
  version,
  kind,
  at: `2026-10-2${version}T00:09:00.000Z`,
  title: "Ops policy",
  folder: "",
  added: version,
  removed: 1,
  writtenBy: writer,
  acceptedBy: null,
  ...extra,
});

const versions = [
  row(3, "accept", { acceptedBy: { id: "person:pat", name: "Pat Example" } }),
  row(2, "edit"),
  row(1, "found", { writtenBy: null }),
];

beforeEach(() => {
  params = {};
  modes = [];
  localStorage.clear();
  for (const k of Object.keys(reads)) delete reads[k];
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  reads["/api/docs/history?id=d1"] = { count: 3, versions, next: null } satisfies DocHistoryPage;
  reads["/api/docs/version?id=d1&version=3"] = {
    version: versions[0],
    from: versions[1],
    parts: [
      { kind: "hunk", heading: "Spend ceiling", lines: [
        { kind: "del", text: "Workspace is $100 a month.", mark: [14, 17] },
        { kind: "add", text: "Workspace is $150 a month.", mark: [14, 17] },
      ] },
      { kind: "fold", count: 2, lines: ["kept one", "kept two"] },
      { kind: "fold", count: 400 },
    ],
  } satisfies DocVersionView;
  reads["/api/docs/version?id=d1&version=2&read"] = { version: versions[1], from: null, content: "The text at version two." } satisfies DocVersionView;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const draw = () => render(<DocTabs doc={doc} head={<h1>{doc.title}</h1>} />);

describe("a document's History (AFK-1974)", () => {
  it("opens on the Document tab, History carrying its count of versions", () => {
    draw();
    expect(screen.getByText("The latest text.")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /History\s*3/ })).toBeTruthy();
  });

  it("lists the versions newest first: accepted with who, edited with its writer, and the found text with no writer", () => {
    params = { history: "all" };
    draw();
    const list = within(screen.getByRole("region", { name: "Versions" }));
    const rows = list.getAllByRole("button").map((b) => b.textContent);
    expect(rows[0]).toMatch(/Version 3.*Accepted.*Pat Example.*Drafted by the Ops manager.*AFK-1901.*\+3.*−1/);
    expect(rows[1]).toMatch(/Version 2.*Message for AFK-1809.*Edited.*\+2.*−1/);
    expect(rows[2]).toMatch(/Version 1.*Found/);
    expect(rows[2]).not.toMatch(/Message for/);
  });

  it("shows the newest version's diff, its changed words marked, and unfolds what is folded", async () => {
    params = { history: "all" };
    const { container } = draw();
    await expectAccessible(document.body, "DocHistory");
    const pane = within(screen.getByRole("region", { name: "Version 3" }));
    expect(pane.getByText(/Accepted by Pat Example/)).toBeTruthy();
    expect(pane.getByText("Spend ceiling")).toBeTruthy();
    expect([...container.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["100", "150"]);
    fireEvent.click(pane.getByRole("button", { name: /2 unchanged lines/ }));
    expect(pane.getByText("kept one")).toBeTruthy();
  });

  it("reads a version as it stood, under a line saying which, with Show the latest", async () => {
    params = { as: "2" };
    draw();
    await expectAccessible(document.body, "DocHistory read");
    expect(screen.getByText("The text at version two.")).toBeTruthy();
    expect(screen.getByText(/As of version 2 · /)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show the latest" }));
    expect(screen.getByText("The latest text.")).toBeTruthy();
  });
});

describe("History in a narrow pane and a wide one (AFK-8092)", () => {
  // jsdom lays nothing out, so History's own width is what the box reports.
  const atWidth = (width: number) =>
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width, height: 600, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 600, toJSON() {} } as DOMRect);
  afterEach(() => vi.restoreAllMocks());

  async function cssOf(classes: string[]): Promise<string> {
    const { compile } = await import("tailwindcss");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const theme = fs.readFileSync(path.join(process.cwd(), "node_modules/tailwindcss/index.css"), "utf8");
    return (await compile(theme.replace(/@import[^;]*;/g, ""), {})).build(classes);
  }

  it("sets the versions beside the version picked behind the shared divider in a wide pane, and a pick only selects", async () => {
    atWidth(700);
    params = { history: "all" };
    draw();
    const divider = screen.getByRole("separator", { name: "Resize the version list" });
    expect(divider.getAttribute("aria-valuenow")).toBe("272");
    // The divider is drawn only where both sides show: from `lg`, in a pane at least 521px wide.
    expect(divider.parentElement!.classList).toContain("lg:@max-[521px]/history:hidden");
    const list = screen.getByRole("region", { name: "Versions" });
    expect(list.classList).toContain("lg:@min-[521px]/history:w-[var(--history-list-w)]");
    expect(list.classList).toContain("lg:@min-[521px]/history:max-w-[calc(100%-321px)]");
    // The newest shows beside the list, its row marked open.
    expect(within(list).getAllByRole("button")[0].getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("region", { name: "Version 3" })).toBeTruthy();
    fireEvent.click(within(list).getAllByRole("button")[1]);
    expect(params.history).toBe("2");
    expect(modes.at(-1)).toBe("replace");
    expect(screen.queryByRole("link", { name: "Back to History" })).toBeNull();
  });

  it("moves the divider with the keys and keeps its width under its own key", () => {
    atWidth(700);
    params = { history: "all" };
    draw();
    const divider = screen.getByRole("separator", { name: "Resize the version list" });
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider.getAttribute("aria-valuenow")).toBe("288");
    expect(localStorage.getItem("afk.docHistoryListWidth")).toBe("288");
    fireEvent.keyDown(divider, { key: "Home" });
    expect(divider.getAttribute("aria-valuenow")).toBe("200");
    fireEvent.doubleClick(divider);
    expect(divider.getAttribute("aria-valuenow")).toBe("272");
  });

  it("shows one at a time in a pane narrower than 521px: the list alone marks no row, a pick is a push, and the version leads with ‹ History", async () => {
    atWidth(400);
    params = { history: "all" };
    draw();
    const list = screen.getByRole("region", { name: "Versions" });
    expect(within(list).getAllByRole("button").some((b) => b.hasAttribute("aria-current"))).toBe(false);
    // Nothing picked: the version is hidden from `lg` in a narrow pane, as below `lg`.
    const version = screen.getByRole("region", { name: "Version 3" });
    expect(version.classList).toContain("lg:@max-[521px]/history:hidden");
    expect(list.classList).not.toContain("lg:@max-[521px]/history:hidden");
    fireEvent.click(within(list).getAllByRole("button")[0]);
    expect(params.history).toBe("3");
    expect(modes.at(-1)).toBe("push");
    // Picked, as the page reads it from the URL once the push lands: the list
    // gives way, and the version names the list it sits in. (The mock keeps
    // each hook's URL state apart, so the page is drawn again from the URL.)
    cleanup();
    draw();
    expect(screen.getByRole("region", { name: "Versions" }).classList).toContain("lg:@max-[521px]/history:hidden");
    expect(screen.getByRole("region", { name: "Version 3" }).classList).not.toContain("lg:@max-[521px]/history:hidden");
    const back = screen.getByRole("link", { name: "Back to History" });
    expect(back.getAttribute("href")).toMatch(/history=all/);
    expect(back.parentElement!.classList).toContain("lg:@max-[521px]/history:flex");
    await expectAccessible(document.body, "DocHistory narrow");
  });

  it("compiles the switch as a container query on History's own width, inside the desk breakpoint", async () => {
    atWidth(400);
    params = { history: "3" };
    draw();
    const list = screen.getByRole("region", { name: "Versions" });
    const css = await cssOf(["@container/history", ...list.classList, "lg:@min-[521px]/history:flex"]);
    expect(css).toMatch(/container-type: inline-size;\s*container-name: history;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container history \(width < 521px\) \{[\s\S]*display: none;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container history \(width >= 521px\) \{[\s\S]*display: flex;/);
  });
});

describe("Print or save as PDF (AFK-13840)", () => {
  // The day on paper is the reader's own, so each case reads it in the zone it runs in.
  const day = (at: string) => format(new Date(at), "d MMM yyyy");
  const press = () => screen.queryByRole("button", { name: "Print or save as PDF" });

  it("sits in the head on the Document tab and opens the browser's print", () => {
    let printed = 0;
    vi.stubGlobal("print", () => (printed += 1));
    draw();
    fireEvent.click(press()!);
    expect(printed).toBe(1);
  });

  it("is on a version being read, and not on the History list", () => {
    params = { as: "2" };
    draw();
    expect(press()).toBeTruthy();
    cleanup();
    params = { history: "all" };
    draw();
    expect(press()).toBeNull();
  });

  it("marks the document for print, leaving the press and the tabs off the paper", () => {
    const { container } = draw();
    const printed = container.querySelector("[data-print-doc]")!;
    expect(printed.textContent).toContain("The latest text.");
    expect(press()!.className).toContain("print:hidden");
    expect(screen.getByRole("tablist").closest(".print\\:hidden")).toBeTruthy();
  });

  it("prints a byline with the newest version and the day it was written", () => {
    const { container } = draw();
    const byline = container.querySelector("p.print\\:block")!;
    expect(byline.textContent).toBe(`version 3 · ${day(versions[0].at)}`);
  });

  it("prints a version being read with its own number and day, and not the screen's As of line", () => {
    params = { as: "2" };
    const { container } = draw();
    expect(container.querySelector("p.print\\:block")!.textContent).toBe(`version 2 · ${day(versions[1].at)}`);
    expect(screen.getByText(/As of version 2/).closest(".print\\:hidden")).toBeTruthy();
  });

  it("prints the date alone before the document's first version", () => {
    reads["/api/docs/history?id=d1"] = { count: 0, versions: [], next: null } satisfies DocHistoryPage;
    const { container } = draw();
    expect(container.querySelector("p.print\\:block")!.textContent).toBe(day(doc.updatedAt));
  });
});
