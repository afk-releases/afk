/**
 * What the doc anchors reading (`read.ts`, AFK-9568) lists and how it is
 * said, apart from TypeScript's parser, so the server reads it without
 * loading the parser (AFK-12957): the files it reads, its findings, and the
 * report `scripts/doc-anchors.mts` prints and a refused Verify ask quotes.
 */

/** The files whose comments it reads, by extension. */
export const READ = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Each changed file the reading reads, with its path at the base where it
 * had one, from `git diff --name-status -M` between the two sides: a
 * deleted file, and one of no extension it reads, left out.
 */
export function changedOf(nameStatus: string): { base: string | null; head: string }[] {
  return nameStatus
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, ...paths] = line.split("\t");
      return { status, base: paths[0], head: paths[paths.length - 1] };
    })
    .filter((c) => !c.status.startsWith("D") && READ.test(c.head))
    .map((c) => ({ base: c.status.startsWith("A") ? null : c.base, head: c.head }));
}

export interface Finding {
  kind: "moved" | "stacked";
  file: string;
  line: number;
  says: string;
}

export interface DocAnchors {
  mergeBase: string;
  head: string;
  files: string[];
  findings: Finding[];
  ok: boolean;
}

export function report(r: DocAnchors): string {
  const out = [`doc anchors: ${r.mergeBase.slice(0, 12)}..${r.head.slice(0, 12)}, ${r.files.length} file(s) read`];
  for (const f of r.findings) out.push(`${f.kind}: ${f.file}:${f.line}: ${f.says}`);
  out.push(r.ok ? "ok: every doc comment sits above the declaration it described" : `${r.findings.length} to put right`);
  return out.join("\n");
}
