/**
 * A check's memory and CPUs as `.afk/checks.yaml` writes them (AFK-6495):
 * the parsers `checks.ts` reads its sizes with, in a leaf, so a file that
 * sizes its runs the same way (`journeys-spec.ts`) loads no checks.
 */

const MIN_CHECK_MEMORY_BYTES = 64 * 1024 ** 2;

const MEMORY_UNITS: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/**
 * `512m`, `1.5g`, `2Gi`, in bytes. Docker reads its own `m` and `g` as
 * binary; here they are, too, so a limit reads the same in either place.
 */
export function parseMemory(value: unknown, what: string): number {
  const m = typeof value === "string" ? /^\s*(\d+(?:\.\d+)?)\s*([kmg]i?)b?\s*$/i.exec(value) : null;
  if (!m) throw new Error(`${what} is "${String(value)}": write a size like 512m, 2g or 1.5Gi`);
  const bytes = Math.round(Number(m[1]) * MEMORY_UNITS[m[2][0].toLowerCase()]);
  if (bytes < MIN_CHECK_MEMORY_BYTES) throw new Error(`${what} is "${value}": a container needs at least 64m`);
  return bytes;
}

/** `2`, `0.5` or `500m` CPUs, in millicores, as Kubernetes reads them. */
export function parseCpu(value: unknown, what: string): number {
  const m = typeof value === "number" ? [String(value), String(value), ""] : typeof value === "string" ? /^\s*(\d+(?:\.\d+)?)\s*(m?)\s*$/.exec(value) : null;
  const millis = m ? Math.round(m[2] === "m" ? Number(m[1]) : Number(m[1]) * 1000) : NaN;
  if (!m || !(millis >= 10)) throw new Error(`${what} is "${String(value)}": write CPUs like 1, 0.5 or 500m`);
  return millis;
}
