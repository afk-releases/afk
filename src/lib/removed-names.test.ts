import { describe, expect, it } from "vitest";
import { codeLike, NAMES_SEARCHED, NOTICE_LINES, namingLines, removedNamesNotice, shortestUniqueSuffix, type NamingLine } from "./removed-names";
import type { Doc } from "./domain/documents";

/** The pure parts of the notice naming the documents that name what a branch removes (AFK-12959). */
describe("what a branch removes, as a document names it (AFK-12959)", () => {
  it("searches a removed path by its shortest suffix no head path shares, and gives none where every suffix is still there", () => {
    expect(shortestUniqueSuffix("src/lib/old-thing.ts", ["src/lib/verify.ts"])).toBe("old-thing.ts");
    expect(shortestUniqueSuffix("src/lib/a/route.ts", ["src/lib/b/route.ts"])).toBe("a/route.ts");
    expect(shortestUniqueSuffix("route.ts", ["src/route.ts"])).toBeNull();
  });

  it("takes an identifier only where it reads as code", () => {
    expect(["readOldStamp", "KEPT_LIMIT", "base64Of"].filter(codeLike)).toEqual(["readOldStamp", "KEPT_LIMIT", "base64Of"]);
    expect(["verify", "tail", "Ab"].filter(codeLike)).toEqual([]);
  });

  it("matches a path and an identifier on their edges only", () => {
    const doc = { id: "d", title: "T", content: "a `src/lib/bar.ts` line.\nfoobar.ts and bar.tsx\nends at bar.ts.\nlistDocsFor\nlistDocs()\n" } as Doc;
    const hits = namingLines([doc], [
      { term: "bar.ts", kind: "path" },
      { term: "listDocs", kind: "identifier" },
    ]);
    expect(hits.map((h) => h.line)).toEqual(["a `src/lib/bar.ts` line.", "ends at bar.ts.", "listDocs()"]);
  });

  it("matches a rooted path only where no directory comes before it", () => {
    const doc = { id: "d", title: "T", content: "The Dockerfile builds it.\nSo does .devcontainer/Dockerfile.\n" } as Doc;
    expect(namingLines([doc], [{ term: "Dockerfile", kind: "path", rooted: true }]).map((h) => h.line)).toEqual(["The Dockerfile builds it."]);
  });

  it("lists at most NOTICE_LINES lines and says how many it left out", () => {
    const hits: NamingLine[] = Array.from({ length: NOTICE_LINES + 3 }, (_, i) => ({ docId: `d${i}`, title: `T${i}`, term: "x.ts", line: `x.ts ${i}` }));
    const notice = removedNamesNotice(hits)!;
    expect(notice.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(NOTICE_LINES);
    expect(notice).toMatch(/…and 3 more lines not shown/);
    expect(removedNamesNotice([])).toBeUndefined();
  });

  it("names the removed names past NAMES_SEARCHED it didn't search, with or without lines found", () => {
    const unsearched = [{ term: "late.ts", kind: "path" as const }, { term: "lateReader", kind: "identifier" as const }];
    const line = `Your branch removes 2 more names than afk searches the store for (${NAMES_SEARCHED}): search_docs each yourself: \`late.ts\`, \`lateReader\`.`;
    expect(removedNamesNotice([], unsearched)).toBe(line);
    expect(removedNamesNotice([{ docId: "d", title: "T", term: "x.ts", line: "x.ts" }], unsearched)!.split("\n").at(-1)).toBe(line);
  });
});
