import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { onTree, walkTree } from "./tree-walk.guard";
import { parseGuardrails } from "@/lib/guardrails/manifest";
import { possessiveCounts } from "@/lib/possessive-chains";
import { ITS_ADVICE, fileStrings, itsBreaches, itsGuarded, type ItsEntry, type ItsRead } from "@/lib/screen-strings";

/*
 * "its" in screen copy, held per file to a committed count (AFK-12321): the
 * UX standard's principle *Copy writes things as things*, which review alone
 * didn't hold (AFK-7216). `screen-its.json` gives each file that holds "its"
 * an entry, `{ "its": n }`, and `"reason"` beside the count where a change
 * raised it; the change Verify reads each raise and its reason. Things
 * written as people stay out: the heuristic flags afk acting, which the
 * principle allows.
 */

const ROOT = join(import.meta.dirname, "../..");

/** Each file the guard reads, from the repo root, with the "its" it holds and the strings that hold them, once the walk has run. */
const screens = new Map<string, ItsRead>();
onTree({
  files: () => {
    const guarded = parseGuardrails(readFileSync(join(ROOT, ".afk/guardrails.yaml"), "utf8"));
    return readdirSync(join(ROOT, "src"), { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile() && itsGuarded(relative(ROOT, join(entry.parentPath, entry.name)), guarded))
      .map((entry) => join(entry.parentPath, entry.name));
  },
  read: (full, text, source) => {
    const file = relative(ROOT, full);
    const strings = fileStrings(file, text, source()).map((s) => s.text).filter((s) => possessiveCounts(s).its);
    screens.set(file, { its: strings.reduce((n, s) => n + possessiveCounts(s).its, 0), strings });
  },
});

function readScreens(): Map<string, ItsRead> {
  walkTree();
  return screens;
}

describe("\"its\" in screen copy", () => {
  it("holds each file to the count screen-its.json gives it", () => {
    const read = readScreens();
    expect(read.size).toBeGreaterThan(700);
    const baseline = JSON.parse(readFileSync(join(ROOT, "src/lib/screen-its.json"), "utf8")) as Record<string, ItsEntry>;
    expect(itsBreaches(read, baseline), ITS_ADVICE).toEqual([]);
  });

  it("reads the files b84fe0b reworded beside the paths, and leaves out guardrail files and role-copy.ts", () => {
    const read = readScreens();
    expect(read.has("src/lib/versions.ts")).toBe(true);
    expect(read.has("src/components/InboxView.tsx")).toBe(true);
    for (const f of ["src/lib/tools/land.ts", "src/lib/role-copy.ts", "src/lib/guardrails/hold.ts", "src/lib/preambles.ts"]) expect(read.has(f), f).toBe(false);
    expect([...read.keys()].some((f) => f.endsWith(".test.ts") || f.endsWith(".test.tsx"))).toBe(false);
  });

  const one = (its: number, strings: string[] = []): Map<string, ItsRead> => new Map([["src/components/X.tsx", { its, strings }]]);

  it("fails a file past its entry, naming the file and the strings", () => {
    const [breach] = itsBreaches(one(2, ["Its checks show here once it starts.", "Waits on its gates"]), { "src/components/X.tsx": { its: 1 } });
    expect(breach).toContain("src/components/X.tsx holds 2 \"its\" where the entry allows 1");
    expect(breach).toContain("\"Waits on its gates\"");
  });

  it("fails a file with no entry that holds any, and passes one that holds none", () => {
    expect(itsBreaches(one(1, ["its token"]), {})).toEqual([expect.stringContaining("src/components/X.tsx holds 1 \"its\" and has no entry")]);
    expect(itsBreaches(one(0), {})).toEqual([]);
  });

  it("fails a file below its entry, asking for the entry to be lowered or removed", () => {
    expect(itsBreaches(one(1), { "src/components/X.tsx": { its: 3 } })).toEqual([expect.stringContaining("lower the entry to 1")]);
    expect(itsBreaches(new Map(), { "src/components/Gone.tsx": { its: 2 } })).toEqual([expect.stringContaining("remove the entry")]);
  });

  it("passes a file at its entry, a raised one with its reason included", () => {
    expect(itsBreaches(one(3), { "src/components/X.tsx": { its: 3, reason: "\"its\" points back to the version named just before" } })).toEqual([]);
  });

  it("tells the builder to restructure, not to use the passive or \"the X's\"", () => {
    expect(ITS_ADVICE).toContain("*Copy writes things as things*");
    expect(ITS_ADVICE).toContain("Restructure the sentence");
    expect(ITS_ADVICE).toContain("Don't fall back on the passive, and don't swap in \"the X's\"");
  });
});
