/**
 * One byte range from a `Range` header, inclusive and clamped to the file:
 * `bytes=a-b`, `bytes=a-` or the suffix `bytes=-n`. Null for no header, or
 * one this does not read (several ranges, another unit), which is answered
 * with the whole file as RFC 9110 allows.
 */
export function parseRange(header: string | null, size: number): [number, number] | null | "unsatisfiable" {
  const m = header?.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return "unsatisfiable";
    return [Math.max(0, size - n), size - 1];
  }
  const start = Number(m[1]);
  if (start >= size) return "unsatisfiable";
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (end < start) return "unsatisfiable";
  return [start, end];
}
