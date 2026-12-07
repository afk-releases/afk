import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, parseModule, resolveImport, runtimeImports } from "./imports";
import { ALWAYS_GUARDED, GUARDRAILS_PATH, globToRegExp, guardedAmong, guardedBy, parseGuardrails } from "./manifest";

/**
 * What afk's guardrail files import is held to the manifest (AFK-2036).
 *
 * `.afk/guardrails.yaml` holds a change to a listed file for a Guardrail
 * approver, and a helper a listed file imports from an unlisted file isn't
 * held. Five times a decider was found sitting in such a helper only after it
 * had landed unheld (AFK-1284, AFK-1371, AFK-1471, AFK-1495, AFK-2006). So
 * every unlisted module a listed file imports at runtime is named in
 * `imports.baseline.json` with a line on why it decides nothing a hold should
 * catch. A new one fails here: list it, move the decider into a listed file,
 * or record why it is plumbing. An entry no listed file imports any more, or
 * one since listed, fails too, so the baseline only shrinks. The baseline sits
 * under `src/lib/guardrails/**`, so once a product holds guardrail changes,
 * a new reason waits for an approver as a listed file's change does.
 *
 * What it can't see: it reads imports only, and only a listed file's own, not
 * its helpers' imports in turn. A decider written inside an unlisted caller of
 * a listed file passes (the delivery verdict in deliver.ts, AFK-2003's
 * `update_repo`), and so does one added to a module already in the baseline,
 * whose reason then no longer holds. Those still rest on review and rule 2.13
 * of the Verification standard.
 */

const BASELINE = path.join(__dirname, "imports.baseline.json");

const HOW =
  "A listed guardrail file imports an unlisted module at runtime. If that module decides anything the Security lead should judge, list it in .afk/guardrails.yaml or move the decider into a listed file. If it is plumbing, add it to src/lib/guardrails/imports.baseline.json with one line on why it decides nothing (AFK-2036).";

/** Every source file in the repo, by repo-relative path; tests aren't runtime. */
function sourceFiles(dir = ROOT, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts") && !/\.(test|guard)\.m?tsx?$/.test(name)) {
      out.push(path.relative(ROOT, full));
    }
  }
  return out;
}

/** Every file of the checkout, whatever its kind, by repo-relative path: past node_modules and git's own. */
function everyFile(dir = ROOT, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) everyFile(full, out);
    else out.push(path.relative(ROOT, full));
  }
  return out;
}

/** Each unlisted module a listed file imports at runtime, with the listed files that import it. */
export function unlistedImports(patterns: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  // The globs compiled once for the whole walk, not once a target (AFK-13355).
  const held = guardedBy(patterns);
  for (const file of sourceFiles().filter(held)) {
    const from = path.join(ROOT, file);
    for (const specifier of runtimeImports(parseModule(from))) {
      const target = resolveImport(specifier, from);
      // A package resolves to its own name, and is not afk's code to hold.
      if (!existsSync(path.join(ROOT, target)) || held(target)) continue;
      const importers = out.get(target) ?? [];
      if (!importers.includes(file)) importers.push(file);
      out.set(target, importers);
    }
  }
  return out;
}

/** What the baseline lacks, and what it holds that it no longer needs. */
export function baselineFaults(imports: Map<string, string[]>, baseline: Record<string, string>): string[] {
  const faults: string[] = [];
  for (const [target, importers] of [...imports].sort(([a], [b]) => a.localeCompare(b))) {
    if (!baseline[target]?.trim()) faults.push(`${target} is imported by ${importers.sort().join(", ")} with no reason`);
  }
  for (const target of Object.keys(baseline).sort()) {
    if (!imports.has(target)) faults.push(`${target} is in the baseline, but no listed file imports it unlisted: take it out`);
  }
  return faults;
}

describe("what afk's guardrail files import (AFK-2036)", () => {
  const patterns = parseGuardrails(readFileSync(path.join(ROOT, GUARDRAILS_PATH), "utf8"));
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, string>;
  // The real tree's reading, taken once for the file's run and shared by its cases (AFK-13355); a case that changes it changes a copy.
  let read: Map<string, string[]> | null = null;
  const realImports = () => (read ??= unlistedImports(patterns));

  it("compiles the globs once and holds exactly what each glob does, over every file of the checkout (AFK-13355)", () => {
    // The hold's own reading (hold.ts), as guardedAmong was before it shared the compiled matcher.
    const res = patterns.map(globToRegExp);
    const each = (p: string) => ALWAYS_GUARDED.includes(p) || res.some((r) => r.test(p));
    const paths = [...everyFile(), ...realImports().keys(), ...ALWAYS_GUARDED, "no/glob/holds/this.txt"];
    const held = guardedBy(patterns);
    expect(paths.filter((p) => held(p) !== each(p))).toEqual([]);
    expect(guardedAmong(paths, patterns)).toEqual(paths.filter(each));
    expect(paths.filter(held).length).toBeGreaterThan(ALWAYS_GUARDED.length);
    expect(held("no/glob/holds/this.txt")).toBe(false);
  });

  it("reads the listed files' imports", () => {
    const imports = realImports();
    // The products area's binding is the commonest import of all (AFK-5228); finding it says the walk reached the listed files.
    expect(imports.get("src/lib/store/bound/products.ts")?.length).toBeGreaterThan(20);
  });

  it("names every unlisted module a listed file imports, with why it decides nothing", () => {
    expect(baselineFaults(realImports(), baseline), HOW).toEqual([]);
  });

  it("keeps the baseline sorted, so a new entry is a one-line diff", () => {
    const keys = Object.keys(baseline);
    expect(keys).toEqual([...keys].sort());
  });

  it("fails on a new unlisted import from a listed file", () => {
    const imports = new Map(realImports());
    imports.set("src/lib/new-decider.ts", ["src/lib/lander.ts"]);
    expect(baselineFaults(imports, baseline)).toContain("src/lib/new-decider.ts is imported by src/lib/lander.ts with no reason");
  });

  it("fails once a module leaves the listed files' imports, or is listed", () => {
    const imports = new Map(realImports());
    imports.delete("src/lib/store/bound/products.ts");
    expect(baselineFaults(imports, baseline)).toContain(
      "src/lib/store/bound/products.ts is in the baseline, but no listed file imports it unlisted: take it out",
    );
  });

  it("follows dynamic imports and re-exports, and erases type-only ones", () => {
    // scripts/kill-switch.mts loads the store only by `await import`, and
    // cell-agent/templates.mts takes only a type from pod-peaks.ts.
    const imports = realImports();
    expect(imports.get("src/lib/store/bound/sessions.ts")).toContain("scripts/kill-switch.mts");
    expect(imports.has("src/lib/pod-peaks.ts")).toBe(false);
  });
});
