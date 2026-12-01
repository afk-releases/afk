import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HANDED_BACK_ENV, ownedRoots } from "./handed-back-reads";
import { earlyReaders, MARKER, setsPipefail, stopsEarly } from "./pipefail-readers";

/**
 * No script that sets pipefail pipes into a reader that stops before its
 * input ends (rule 2.34 of the Verification standard, AFK-4661).
 *
 * The writer of such a pipeline dies of SIGPIPE once its reader has gone, and
 * under pipefail the pipeline fails although the reader matched: on every run
 * past the pipe's 64 KiB and what the reader takes in, and now and then on
 * less. So a script tests text it holds with a bash match, hands the reader a
 * here-string, or lets the reader take the whole input (`grep … >/dev/null`).
 * A line whose status can't matter (a `head` inside an argument, a pipeline in
 * a quoted script that a shell without pipefail runs) carries
 * `# pipefail-ok: <why>`: the line where its pipeline can take a comment, or,
 * in a quoted script, the reader's own line, where the script's shell reads
 * it as one.
 *
 * It reads every shell script in the tree, by its `.sh` name or its shebang.
 * Scripts inside YAML, Dockerfile `RUN` lines and the scripts TypeScript
 * writes are out of its sight, and stay with 2.34's Verify read: the eval
 * suite's scaffolds among them, which a check hands back, so no other check
 * may read them (AFK-8151).
 */

const ROOT = path.resolve(__dirname, "../..");
const SKIPPED = new Set(["node_modules", ".git", ".next"]);
const HANDED_BACK = ownedRoots(JSON.parse(process.env[HANDED_BACK_ENV] || "[]") as string[]);

/** Whether a file with no extension starts with a shebang naming bash or sh. */
const shebangShell = (file: string): boolean => /^#!.*\b(ba)?sh\b/.test(readFileSync(file, "utf8").slice(0, 200).split("\n")[0]!);

function shellScripts(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = path.relative(ROOT, full);
    if (SKIPPED.has(name) || HANDED_BACK.some((r) => rel === r || rel.startsWith(`${r}/`))) continue;
    const stat = statSync(full);
    if (stat.isDirectory()) shellScripts(full, out);
    else if (name.endsWith(".sh") || (!name.includes(".") && stat.size > 2 && shebangShell(full))) out.push(full);
  }
  return out;
}

const scripts = shellScripts(ROOT)
  .map((file) => ({ name: path.relative(ROOT, file), text: readFileSync(file, "utf8") }))
  .filter(({ text }) => setsPipefail(text));

describe("scripts under pipefail", () => {
  it("are read by name and by shebang", () => {
    expect(scripts.map(({ name }) => name)).toEqual(expect.arrayContaining(["deploy/cell/check.sh", "deploy/local/up.sh", "scripts/setup-mac-host.sh", "images/shell/afk-kube-signin"]));
  });

  it("pipe into no reader that stops before its input ends, but on a marked line", () => {
    const unmarked = scripts.flatMap(({ name, text }) => {
      const lines = text.split("\n");
      return earlyReaders(text)
        .filter((r) => !MARKER.test(lines[r.markerLine - 1] ?? "") && !MARKER.test(lines[r.line - 1] ?? ""))
        .map((r) => `${name}:${r.markerLine}: \`${r.reader}\` stops before its input ends: read the whole input, or mark the line \`# pipefail-ok: <why>\``);
    });
    expect(unmarked).toEqual([]);
  });

  it("carry the marker only where a reader stops early", () => {
    const stale = scripts.flatMap(({ name, text }) => {
      const marked = new Set(earlyReaders(text).flatMap((r) => [r.line, r.markerLine]));
      return text.split("\n").flatMap((line, i) => (MARKER.test(line) && !marked.has(i + 1) ? [`${name}:${i + 1}`] : []));
    });
    expect(stale).toEqual([]);
  });
});

describe("the splitter", () => {
  const readers = (script: string) => earlyReaders(script).map((r) => [r.line, r.markerLine, r.reader]);

  it("reads which set pipefail", () => {
    expect(setsPipefail("#!/usr/bin/env bash\nset -euo pipefail\n")).toBe(true);
    expect(setsPipefail("set -Eeuo pipefail\n")).toBe(true);
    expect(setsPipefail("set -e\nset -o pipefail\n")).toBe(true);
    expect(setsPipefail("set -eu\n# pipefail is off here\n")).toBe(false);
  });

  it("reads the readers that stop early", () => {
    for (const reader of ["grep -q x", "grep -qx x", "grep -qE x", "grep -Eq x", "grep -m1 x", "grep -m 1 x", "grep -l x", "egrep -q x", "fgrep --quiet x", "grep --silent x", "grep --max-count=1 x", "grep --files-with-matches x", "head", "head -1", "head -c 400", "awk '/x/ { print; exit }'", "sed -n '/x/{p;q}'", "sed 1q", "LC_ALL=C grep -q x"]) expect(stopsEarly(reader), reader).not.toBeNull();
    for (const reader of ["grep x", "grep -v x", "grep -c x", "grep -E 'q|m'", "awk '{ print $1 }'", "sed 's/q/x/'", "sed -n 's/a/b/p'", "tail -1", "cut -c1-9", "python3 -c 'import sys'"]) expect(stopsEarly(reader), reader).toBeNull();
  });

  it("reads only a pipeline's later commands", () => {
    expect(readers("set -o pipefail\nhead -1 file | sort\n")).toEqual([]);
    expect(readers("set -o pipefail\nk get x | grep -q y && ok\n")).toEqual([[2, 2, "grep -q"]]);
    expect(readers("a || grep -q y\nb && head -1 f\nc; grep -q z\n")).toEqual([]);
  });

  it("reads inside substitutions, quoted scripts and groups", () => {
    expect(readers('X=$(a | head -1)\n')).toEqual([[1, 1, "head"]]);
    expect(readers('echo "got $(a | head -1)"\n')).toEqual([[1, 1, "head"]]);
    expect(readers("sh -c 'ls x | head -5'\n")).toEqual([[1, 1, "head"]]);
    expect(readers("if a | b | grep -q c; then :; fi\n")).toEqual([[1, 1, "grep -q"]]);
    expect(readers("while read -r x; do echo $x | head -1; done < f\n")).toEqual([[1, 1, "head"]]);
    expect(readers("X=`a | head -1`\n")).toEqual([[1, 1, "head"]]);
  });

  it("takes no pipe from quotes, arithmetic, comments or here-documents", () => {
    expect(readers("grep -E '^(a|b)$' f\n")).toEqual([]);
    expect(readers("echo $((a | 4)) # x | head\n")).toEqual([]);
    expect(readers("cat <<EOF\na | head -1\nEOF\nb | sort\n")).toEqual([]);
    expect(readers("cat <<-'EOF'\n\ta | grep -q x\n\tEOF\n")).toEqual([]);
    expect(readers("x=$(grep -c y <<<\"$z\")\n")).toEqual([]);
  });

  it("names the line a continued pipeline takes its marker on", () => {
    expect(readers("k get x \\\n  | grep -v y \\\n  | head -1\nnext\n")).toEqual([[3, 3, "head"]]);
    expect(readers("k get x \\\n  | head -1 \\\n  | sort\n")).toEqual([[2, 3, "head"]]);
    expect(readers("k run --command -- sh -c '\n  ls | head -1\n  true' >/dev/null\nnext\n")).toEqual([[2, 3, "head"]]);
    expect(readers("a |\n  head -1\n")).toEqual([[2, 2, "head"]]);
  });

  it("takes a marker that gives a reason", () => {
    expect(MARKER.test("echo $(a | head -1) # pipefail-ok: inside echo's argument")).toBe(true);
    expect(MARKER.test("a | head -1 # pipefail-ok:")).toBe(false);
  });
});
