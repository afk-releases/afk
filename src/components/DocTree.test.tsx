// @vitest-environment jsdom
//
// AFK-1975. The Docs tree nests its folders and starts with every one closed.
// The folders above the selected document open, however it was selected, and
// stay as the reader leaves them.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocMeta } from "@/lib/domain/documents";
import { SidebarProvider } from "@/components/ui/sidebar";
import DocTree from "./DocTree";

const meta = (id: string, title: string, folder = ""): DocMeta => ({
  id,
  productId: "p1",
  clientId: null,
  todoId: null,
  sessionId: null,
  roleJob: null,
  creatorSessionId: null,
  record: false,
  plan: false,
  artefact: false,
  title,
  folder,
  description: "",
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-20T08:00:00.000Z",
  acceptedAt: null,
});

const docs = [
  meta("goals", "Goals"),
  meta("adr1", "ADR one", "adr"),
  meta("hosting", "Hosting", "architecture"),
  meta("memory", "Auto memory", "architecture/sessions"),
  meta("fold", "Fold", "architecture/sessions/lifecycle"),
  meta("glossary", "Glossary", "terms"),
];

let scrolled: string[] = [];
beforeEach(() => {
  scrolled = [];
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this.dataset.docId ?? "");
  };
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function tree(props: { docs?: DocMeta[]; selectedDocId?: string | null; onSelect?: (id: string | null) => void; designsFailure?: string }) {
  return (
    <SidebarProvider>
      <DocTree
        docs={props.docs ?? docs}
        designsFailure={props.designsFailure ?? null}
        empty="Nothing here."
        doc={null}
        docLoading={false}
        selectedDocId={props.selectedDocId ?? null}
        onSelect={props.onSelect ?? (() => {})}
        drilledIn={false}
        back={null}
      />
    </SidebarProvider>
  );
}

const folder = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name} \\d+ documents?$`) });

describe("DocTree", () => {
  it("starts with every folder closed, folders before documents, each with a count of all beneath it", () => {
    render(tree({}));
    const rows = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
    expect(rows).toEqual(["adr 1 document", "architecture 3 documents", "terms 1 document", "Goals"]);
    for (const name of ["adr", "architecture", "terms"]) expect(folder(name).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Hosting")).toBeNull();
  });

  it("opens a folder by its row, nests its subfolders inside, and closes it again", () => {
    render(tree({}));
    fireEvent.click(folder("architecture"));
    expect(folder("architecture").getAttribute("aria-expanded")).toBe("true");
    const inside = within(folder("architecture").closest("li")!.querySelector("ul")!);
    expect(inside.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["sessions 2 documents", "Hosting"]);
    expect(folder("sessions").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(folder("architecture"));
    expect(screen.queryByText("Hosting")).toBeNull();
  });

  it("opens every folder above a selected document and brings its row into view", () => {
    render(tree({ selectedDocId: "fold" }));
    for (const name of ["architecture", "sessions", "lifecycle"]) expect(folder(name).getAttribute("aria-expanded")).toBe("true");
    expect(folder("adr").getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Fold" }).getAttribute("data-active")).not.toBeNull();
    expect(scrolled).toEqual(["fold"]);
  });

  it("opens the folders of a document selected from outside the tree, as a doc: link does", () => {
    const { rerender } = render(tree({ selectedDocId: "goals" }));
    expect(folder("terms").getAttribute("aria-expanded")).toBe("false");
    rerender(tree({ selectedDocId: "glossary" }));
    expect(folder("terms").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Glossary" })).toBeTruthy();
  });

  it("closes no folder when another document is selected, nor when the list is read again", () => {
    const onSelect = vi.fn();
    const { rerender } = render(tree({ selectedDocId: "memory", onSelect }));
    fireEvent.click(folder("adr"));
    fireEvent.click(screen.getByRole("button", { name: "ADR one" }));
    expect(onSelect).toHaveBeenCalledWith("adr1");
    rerender(tree({ selectedDocId: "adr1", onSelect }));
    for (const name of ["adr", "architecture", "sessions"]) expect(folder(name).getAttribute("aria-expanded")).toBe("true");

    // The reader closes the open document's own folder; a re-read of the list
    // (a fresh array, as a poll brings) leaves it closed.
    fireEvent.click(folder("adr"));
    rerender(tree({ docs: docs.map((d) => ({ ...d })), selectedDocId: "adr1", onSelect }));
    expect(folder("adr").getAttribute("aria-expanded")).toBe("false");
    expect(folder("architecture").getAttribute("aria-expanded")).toBe("true");
  });

  it("opens a selected document's folders once the list arrives after it", () => {
    const { rerender } = render(tree({ docs: [], selectedDocId: "fold" }));
    rerender(tree({ selectedDocId: "fold" }));
    expect(folder("lifecycle").getAttribute("aria-expanded")).toBe("true");
  });
});

/* AFK-8509: with no documents and the designs' read failed, the pane claims
   nothing to read about the designs, and the tree says why they're missing. */
describe("a tree whose designs couldn't be read (AFK-8509)", () => {
  it("reads No docs yet beside the shared line, never Nothing to read yet", () => {
    render(tree({ docs: [], designsFailure: "afk couldn't be reached." }));
    expect(screen.getByText("No docs yet.")).toBeTruthy();
    expect(screen.queryByText("Nothing to read yet.")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("The designs couldn't be read. afk couldn't be reached.");
  });
});
