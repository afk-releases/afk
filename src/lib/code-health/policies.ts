import { adoptedVersion } from "../starter-texts";

/**
 * Where a product stands on Code health, read from its policies (AFK-11279,
 * the code-health plan's C4): whether its Verification standard has adopted
 * the section, and the share its Quality register targets.
 */

/**
 * Whether a Verification standard has adopted Code health: a section headed
 * so, naming the starter version it came from (`adoptedVersion`). The one
 * decider (rule 2.8): the refusal before a Verify round asks it, and so does
 * Metrics, which shows no refusals for a product that hasn't.
 */
export function adoptsCodeHealth(standard: string): boolean {
  return adoptedVersion(standard, "Code health") !== null;
}

/** What a product's policies say of Code health: whether its standard adopted the section, and the share its accepted register targets. */
export interface CodeHealthFacts {
  adopted: boolean;
  target: number | null;
}

/** A product's policies as `codeHealthPolicyReadings` reads them through `adoptsCodeHealth` and `codeHealthTarget`. */
export interface CodeHealthPolicies {
  standard: boolean | null;
  register: { parsed: number | null; accepted: boolean } | null;
}

/**
 * Where a product stands on Code health, from its policies as read: a
 * target only from a register a person accepted (AFK-10371). The one
 * decider (rule 2.8): Metrics and `read_code_health` both ask it, so the
 * share they set beside a target is set beside the same one.
 */
export function codeHealthFactsOf(p: CodeHealthPolicies | undefined): CodeHealthFacts {
  return { adopted: p?.standard === true, target: p?.register?.accepted ? p.register.parsed : null };
}

const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());

const TARGET = /^(\d+(?:\.\d+)?)\s*%/;

/** The share a row's Target cell opens with, as a fraction, where its Quality cell is Code health. */
function targetOfRow(cells: string[], quality: number, target: number): number | null {
  if (cells[quality]?.toLowerCase() !== "code health") return null;
  const m = TARGET.exec(cells[target] ?? "");
  return m ? Number(m[1]) / 100 : null;
}

/**
 * The share of new or changed functions landed without a smell that a
 * Quality register targets: the percentage its Code health row's Target
 * opens with, as a fraction (afk's Q15, 98%, is 0.98). Null where the
 * register has no such row, or the row's Target opens with no percentage.
 */
export function codeHealthTarget(register: string): number | null {
  let columns: { quality: number; target: number } | null = null;
  for (const line of register.split("\n")) {
    if (!line.trim().startsWith("|")) continue;
    const cells = cellsOf(line);
    if (cells.includes("Quality")) columns = { quality: cells.indexOf("Quality"), target: cells.indexOf("Target") };
    else if (columns) {
      const found = targetOfRow(cells, columns.quality, columns.target);
      if (found !== null) return found;
    }
  }
  return null;
}
