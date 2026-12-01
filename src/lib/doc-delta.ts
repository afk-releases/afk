/**
 * A document version's text, kept as a delta from the version before
 * (AFK-1969): a line diff, each changed run trimmed to the characters that
 * differ, so an `edit_doc` that changes three words in a long paragraph keeps
 * those words and not the paragraph twice.
 *
 * A delta is a list of steps over the text before: a positive number keeps
 * that many characters, a negative one drops that many, and a string is put
 * in. `applyDelta(a, makeDelta(a, b))` is `b`, always: the delta is only ever
 * less compact, never wrong, where the diff gives up (`MAX_EDITS`).
 */
export type Delta = (number | string)[];

/** A line of the text with its newline, so lines join back to the text exactly. */
export function linesOf(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/**
 * Past this many line edits the diff stops looking for the shortest script
 * and replaces what is left whole: Myers' search keeps one row per edit, so a
 * rewrite of a long document would otherwise hold rows by the thousand.
 */
const MAX_EDITS = 2_000;

/** One run of the line diff: lines kept, or lines of `a` replaced by lines of `b`. */
export type LineRun =
  | { kind: "same"; lines: string[] }
  | { kind: "change"; removed: string[]; added: string[] };

/**
 * The line diff of two texts as runs, shortest script first (Myers), with
 * the lines both share at either end kept without searching.
 */
export function lineRuns(a: string, b: string): LineRun[] {
  const x = linesOf(a);
  const y = linesOf(b);
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const runs: LineRun[] = [];
  const push = (run: LineRun) => {
    const last = runs[runs.length - 1];
    if (run.kind === "same") {
      if (run.lines.length === 0) return;
      if (last?.kind === "same") last.lines.push(...run.lines);
      else runs.push(run);
    } else {
      if (run.removed.length === 0 && run.added.length === 0) return;
      if (last?.kind === "change") {
        last.removed.push(...run.removed);
        last.added.push(...run.added);
      } else runs.push(run);
    }
  };
  push({ kind: "same", lines: x.slice(0, head) });
  for (const step of middle(x.slice(head, x.length - tail), y.slice(head, y.length - tail))) push(step);
  push({ kind: "same", lines: x.slice(x.length - tail) });
  return runs;
}

/** Myers' O(ND) diff of two line lists, as runs; past MAX_EDITS, one change of the whole. */
function middle(x: string[], y: string[]): LineRun[] {
  const n = x.length;
  const m = y.length;
  if (n === 0 || m === 0) return [{ kind: "change", removed: x, added: y }];
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, MAX_EDITS); d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let j = i - k;
      while (i < n && j < m && x[i] === y[j]) {
        i++;
        j++;
      }
      v[offset + k] = i;
      if (i >= n && j >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return [{ kind: "change", removed: x, added: y }];
  // Walk back through the rows each edit left, collecting the script backwards.
  const steps: LineRun[] = [];
  let i = n;
  let j = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d];
    const at = (k: number) => row[k + d + 1];
    const k = i - j;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevI = at(prevK);
    const prevJ = prevI - prevK;
    const same: string[] = [];
    while (i > prevI + (down ? 0 : 1) && j > prevJ + (down ? 1 : 0)) {
      same.unshift(x[i - 1]);
      i--;
      j--;
    }
    steps.unshift({ kind: "same", lines: same });
    if (down) {
      steps.unshift({ kind: "change", removed: [], added: [y[j - 1]] });
      j--;
    } else {
      steps.unshift({ kind: "change", removed: [x[i - 1]], added: [] });
      i--;
    }
  }
  steps.unshift({ kind: "same", lines: x.slice(0, i) });
  const runs: LineRun[] = [];
  for (const s of steps) {
    const last = runs[runs.length - 1];
    if (s.kind === "same") {
      if (s.lines.length === 0) continue;
      if (last?.kind === "same") last.lines.push(...s.lines);
      else runs.push({ kind: "same", lines: [...s.lines] });
    } else if (last?.kind === "change") {
      last.removed.push(...s.removed);
      last.added.push(...s.added);
    } else runs.push({ kind: "change", removed: [...s.removed], added: [...s.added] });
  }
  return runs;
}

/** The delta that turns `a` into `b`. */
export function makeDelta(a: string, b: string): Delta {
  const out: Delta = [];
  const keep = (n: number) => {
    if (n <= 0) return;
    const last = out[out.length - 1];
    if (typeof last === "number" && last > 0) out[out.length - 1] = last + n;
    else out.push(n);
  };
  const drop = (n: number) => {
    if (n <= 0) return;
    const last = out[out.length - 1];
    if (typeof last === "number" && last < 0) out[out.length - 1] = last - n;
    else out.push(-n);
  };
  const put = (s: string) => {
    if (s === "") return;
    const last = out[out.length - 1];
    if (typeof last === "string") out[out.length - 1] = last + s;
    else out.push(s);
  };
  if (a === b) {
    keep(a.length);
    return out;
  }
  for (const run of lineRuns(a, b)) {
    if (run.kind === "same") {
      keep(run.lines.reduce((sum, l) => sum + l.length, 0));
      continue;
    }
    const was = run.removed.join("");
    const now = run.added.join("");
    let p = 0;
    while (p < was.length && p < now.length && was.charCodeAt(p) === now.charCodeAt(p)) p++;
    let s = 0;
    while (s < was.length - p && s < now.length - p && was.charCodeAt(was.length - 1 - s) === now.charCodeAt(now.length - 1 - s)) s++;
    keep(p);
    drop(was.length - p - s);
    put(now.slice(p, now.length - s));
    keep(s);
  }
  return out;
}

/** The text a delta makes of `a`. Throws where the delta doesn't fit `a`, which is a version chain broken. */
export function applyDelta(a: string, delta: Delta): string {
  let at = 0;
  let out = "";
  for (const step of delta) {
    if (typeof step === "string") out += step;
    else if (step > 0) {
      if (at + step > a.length) throw new Error("a document version's delta runs past the text before it");
      out += a.slice(at, at + step);
      at += step;
    } else at -= step;
  }
  if (at !== a.length) throw new Error("a document version's delta does not cover the text before it");
  return out;
}

/** The characters a delta puts in and takes out. */
export function deltaSize(delta: Delta): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const step of delta) {
    if (typeof step === "string") added += step.length;
    else if (step < 0) removed -= step;
  }
  return { added, removed };
}

/** How long a delta is as it is stored: what the snapshot rule weighs against the text. */
export function deltaLength(delta: Delta): number {
  return JSON.stringify(delta).length;
}
