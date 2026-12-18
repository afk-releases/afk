import { describe, expect, it } from "vitest";
import type { DocMeta } from "./domain/documents";
import { docTree, folderPaths, type DocFolder } from "./doc-tree";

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

/** The tree as names and counts, folders before documents, as it draws. */
function outline(folder: DocFolder): unknown {
  return {
    folders: folder.folders.map((f) => ({ [`${f.name} ${f.count}`]: outline(f) })),
    docs: folder.docs.map((d) => d.title),
  };
}

describe("docTree", () => {
  it("nests each part of a folder path under the part before it", () => {
    const root = docTree([
      meta("a", "Auto memory", "architecture/sessions"),
      meta("b", "Fold", "architecture/sessions/lifecycle"),
      meta("c", "Hosting", "architecture"),
    ]);
    const architecture = root.folders[0];
    expect(architecture).toMatchObject({ name: "architecture", path: "architecture" });
    const sessions = architecture.folders[0];
    expect(sessions).toMatchObject({ name: "sessions", path: "architecture/sessions" });
    expect(sessions.folders[0]).toMatchObject({ name: "lifecycle", path: "architecture/sessions/lifecycle" });
    expect(sessions.folders[0].docs.map((d) => d.id)).toEqual(["b"]);
  });

  it("orders subfolders, then documents, by name and case-insensitively", () => {
    const root = docTree([
      meta("1", "overview"),
      meta("2", "Demotion record"),
      meta("3", "ADR one", "adr"),
      meta("4", "DESIGN.md"),
      meta("5", "Zed", "architecture/Zeta"),
      meta("6", "Alpha", "architecture/alpha"),
      meta("7", "Hosting", "architecture"),
      meta("8", "Billing", "Billing"),
    ]);
    expect(outline(root)).toEqual({
      folders: [
        { "adr 1": { folders: [], docs: ["ADR one"] } },
        {
          "architecture 3": {
            folders: [
              { "alpha 1": { folders: [], docs: ["Alpha"] } },
              { "Zeta 1": { folders: [], docs: ["Zed"] } },
            ],
            docs: ["Hosting"],
          },
        },
        { "Billing 1": { folders: [], docs: ["Billing"] } },
      ],
      docs: ["Demotion record", "DESIGN.md", "overview"],
    });
  });

  it("counts every document beneath a folder at any depth", () => {
    const root = docTree([
      meta("a", "A", "architecture"),
      meta("b", "B", "architecture/sessions"),
      meta("c", "C", "architecture/sessions/lifecycle"),
      meta("d", "D", "architecture/sessions/lifecycle"),
      meta("e", "E"),
    ]);
    expect(root.count).toBe(5);
    expect(root.folders[0].count).toBe(4);
    expect(root.folders[0].folders[0].count).toBe(3);
    expect(root.folders[0].folders[0].folders[0].count).toBe(2);
  });

  it("keeps the root's own documents on the root, and makes no folder of stray slashes", () => {
    const root = docTree([meta("a", "Overview"), meta("b", "Glossary", "/terms/"), meta("c", "Goals", "")]);
    expect(root.docs.map((d) => d.title)).toEqual(["Goals", "Overview"]);
    expect(root.folders.map((f) => f.path)).toEqual(["terms"]);
    expect(docTree([]).folders).toEqual([]);
  });
});

describe("folderPaths", () => {
  it("lists every folder above a document, outermost first", () => {
    expect(folderPaths("architecture/sessions/lifecycle")).toEqual([
      "architecture",
      "architecture/sessions",
      "architecture/sessions/lifecycle",
    ]);
    expect(folderPaths("")).toEqual([]);
  });
});
