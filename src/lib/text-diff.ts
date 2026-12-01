/**
 * A line diff of two texts (AFK-3142), as `read_todo`'s history shows a
 * change to a todo's title, body or done-when: the lines taken out, marked
 * `-`, and put in, marked `+`, each run of them after `@@` and the number of
 * its first line in the text before. Lines the change left alone are not
 * shown. Cut at `max` characters, saying how much more there was.
 */
export function lineDiff(before: string, after: string, max = 4000): string {
  const a = before.split("\n");
  const b = after.split("\n");
  // The lines both ends share are not compared, so a long body edited in
  // one place costs what that place does.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const out: string[] = [];
  if (x.length * y.length > 250_000) {
    // Too far apart to align line by line: what went, then what came.
    out.push(`@@ ${head + 1}`, ...x.map((l) => `- ${l}`), ...y.map((l) => `+ ${l}`));
  } else {
    // Longest common subsequence, walked from the front.
    const n = x.length, m = y.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0, j = 0, open = false;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) { i++; j++; open = false; continue; }
      if (!open) { out.push(`@@ ${head + i + 1}`); open = true; }
      if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) out.push(`+ ${y[j++]}`);
      else out.push(`- ${x[i++]}`);
    }
  }
  const text = out.join("\n");
  return text.length <= max ? text : `${text.slice(0, max)}\n… cut, ${text.length - max} more characters`;
}
