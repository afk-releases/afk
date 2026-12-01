import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "./imports";
import { GUARDRAILS_PATH, guardedAmong, parseGuardrails } from "./manifest";

/**
 * What afk's listed chart templates include is held to the manifest (AFK-6918).
 *
 * A Helm template decides through the helpers it includes, wherever in its
 * chart they are defined, so a listed template that includes a helper from an
 * unlisted `_helpers.tpl` decides through code no hold shows the Security
 * lead. Three times a fence decision changed that way past its verdict
 * (AFK-4739, AFK-4968, AFK-6479). So every helper a listed file under a
 * chart's templates includes is defined in a listed file, or named in
 * `helm-includes.baseline.json` with a line on why it decides nothing. A new
 * one fails here: move it into its chart's `_fence.tpl`, or record why it is
 * a name, a label or a size. An entry no listed file includes from an
 * unlisted one any more fails too, so the baseline only shrinks. It is the
 * Helm half of imports.test.ts (AFK-2036), and sits beside it under
 * `src/lib/guardrails/**`, so a new reason waits for an approver.
 *
 * What it can't see: one added to a helper already in the baseline, whose
 * reason then no longer holds, which rests on review. A decision written in
 * values.yaml, which a helper only reads, is chart-values.test.ts's (AFK-7748).
 */

const BASELINE = path.join(__dirname, "helm-includes.baseline.json");

const HOW =
  "A listed chart template includes a helper defined in an unlisted file. If the helper decides anything the Security lead should judge, move it into its chart's templates/_fence.tpl, which .afk/guardrails.yaml lists. If it is a name, a label or a size, add it to src/lib/guardrails/helm-includes.baseline.json with one line on why it decides nothing (AFK-6918).";

/** Each chart's templates directory, repo-relative: wherever a Chart.yaml sits. */
function chartTemplates(dir = ROOT, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) chartTemplates(full, out);
    else if (name === "Chart.yaml") out.push(path.relative(ROOT, path.join(dir, "templates")));
  }
  return out;
}

/** The helpers a template defines. */
export function helmDefines(text: string): string[] {
  return [...text.matchAll(/\{\{-?\s*define\s+"([^"]+)"/g)].map((m) => m[1]);
}

/** The helpers a template includes, by `include` or `template`, once each. */
export function helmIncludes(text: string): string[] {
  return [...new Set([...text.matchAll(/\b(?:include|template)\s+"([^"]+)"/g)].map((m) => m[1]))];
}

/** One chart's templates, by repo-relative path, with their text. */
export type ChartFiles = Map<string, string>;

function readChart(templates: string): ChartFiles {
  const files: ChartFiles = new Map();
  for (const name of readdirSync(path.join(ROOT, templates)).sort()) {
    const rel = `${templates}/${name}`;
    if (statSync(path.join(ROOT, rel)).isFile()) files.set(rel, readFileSync(path.join(ROOT, rel), "utf8"));
  }
  return files;
}

/** Each helper a listed file includes from an unlisted file, with the listed files that include it. */
export function unlistedHelpers(charts: ChartFiles[], patterns: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const files of charts) {
    const definedIn = new Map<string, string>();
    for (const [file, text] of files) for (const name of helmDefines(text)) definedIn.set(name, file);
    for (const file of guardedAmong([...files.keys()], patterns)) {
      for (const name of helmIncludes(files.get(file)!)) {
        const at = definedIn.get(name);
        // A helper no template defines fails Helm's own render, not this.
        if (!at || guardedAmong([at], patterns).length > 0) continue;
        const includers = out.get(name) ?? [];
        if (!includers.includes(file)) includers.push(file);
        out.set(name, includers);
      }
    }
  }
  return out;
}

/** What the baseline lacks, and what it holds that it no longer needs. */
export function helperFaults(helpers: Map<string, string[]>, baseline: Record<string, string>): string[] {
  const faults: string[] = [];
  for (const [name, includers] of [...helpers].sort(([a], [b]) => a.localeCompare(b))) {
    if (!baseline[name]?.trim()) faults.push(`${name} is included by ${includers.sort().join(", ")} from an unlisted file, with no reason`);
  }
  for (const name of Object.keys(baseline).sort()) {
    if (!helpers.has(name)) faults.push(`${name} is in the baseline, but no listed file includes it from an unlisted one: take it out`);
  }
  return faults;
}

describe("what afk's listed chart templates include (AFK-6918)", () => {
  const patterns = parseGuardrails(readFileSync(path.join(ROOT, GUARDRAILS_PATH), "utf8"));
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, string>;
  const charts = chartTemplates().sort().map(readChart);

  it("reads each chart's listed templates", () => {
    const helpers = unlistedHelpers(charts, patterns);
    // Every listed template of each chart labels what it renders; finding the labels says the walk reached them.
    expect(helpers.get("afk-cell.labels")?.length).toBeGreaterThan(5);
    expect(helpers.get("afk-hub.labels")).toContain("deploy/hub/chart/templates/door.yaml");
    expect(helpers.get("afk-integration.labels")).toContain("deploy/integration/chart/templates/cell-rbac.yaml");
  });

  it("names every helper a listed template includes from an unlisted file, with why it decides nothing", () => {
    expect(helperFaults(unlistedHelpers(charts, patterns), baseline), HOW).toEqual([]);
  });

  it("keeps the baseline sorted, so a new entry is a one-line diff", () => {
    const keys = Object.keys(baseline);
    expect(keys).toEqual([...keys].sort());
  });

  it("fails on a listed template's include of a helper from an unlisted file", () => {
    const chart: ChartFiles = new Map([
      ["c/templates/_helpers.tpl", '{{- define "c.name" -}}c{{- end -}}\n{{- define "c.open" -}}{{- end -}}'],
      ["c/templates/_fence.tpl", '{{- define "c.shut" -}}{{ include "c.open" . }}{{- end -}}'],
      ["c/templates/policy.yaml", '{{ include "c.name" . }} {{ template "c.shut" . }}'],
      ["c/templates/other.yaml", '{{ include "c.open" . }}'],
    ]);
    const listed = ["c/templates/_fence.tpl", "c/templates/policy.yaml"];
    expect(helperFaults(unlistedHelpers([chart], listed), { "c.name": "a name" })).toEqual([
      "c.open is included by c/templates/_fence.tpl from an unlisted file, with no reason",
    ]);
  });

  it("fails once a helper leaves the listed files' includes, or is moved into a listed file", () => {
    const helpers = new Map(unlistedHelpers(charts, patterns));
    helpers.delete("afk-cell.labels");
    expect(helperFaults(helpers, baseline)).toContain(
      "afk-cell.labels is in the baseline, but no listed file includes it from an unlisted one: take it out",
    );
  });
});
