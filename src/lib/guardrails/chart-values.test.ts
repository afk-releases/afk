import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ROOT } from "./imports";
import { GUARDRAILS_PATH, guardedAmong, parseGuardrails } from "./manifest";

/**
 * The defaults afk's listed chart templates read are pinned (AFK-7748).
 *
 * A listed template decides through the values it reads as much as through
 * its own text, and a fence delivery renders the chart's values.yaml, as a
 * cell agent's upgrade reuses it, so the defaults there are fence choices: the
 * gateway's and resolver's images, the open mirrors, the denied ranges,
 * whether the cell checks release signatures. values.yaml isn't listed, since
 * most of its changes are sizes and comments, so every values path a listed
 * file under a chart's templates reads, or a helper it includes from an
 * unlisted file reads, has its default pinned in `chart-values.pins.json`,
 * or is named in `chart-values.baseline.json` with why it decides nothing. A
 * changed default then fails here until its pin changes too, and the pins sit
 * under `src/lib/guardrails/**`, so that change waits for an approver. A new
 * read fails until it is pinned or baselined, and an entry nothing reads any
 * more fails too.
 *
 * A pin holds the whole subtree at its path. A path is read as written
 * (`.Values.a.b`, `$.Values`, `.root.Values`, `(index . 0).Values`), through
 * `(.Values.a | default dict).b`, and through a variable a define assigns it
 * to (`$v := .Values.a | default dict`, then `$v.b`); a variable used bare
 * reads its whole path. A `with` or `range` over a path reads the whole of it.
 *
 * The baseline holds a size, count, storage class, priority or name that no
 * listed template feeds into a NetworkPolicy, RBAC, admission, egress or
 * allow-list, image or verify setting (the Security lead, 22 Nov 2026).
 *
 * What it can't see: each installation's own values in afk-deploy, which
 * reach a cell or the hub only by a delivery, judged as the Ops policy sets
 * out.
 */

const PINS = path.join(__dirname, "chart-values.pins.json");
const BASELINE = path.join(__dirname, "chart-values.baseline.json");

const HOW =
  "A listed chart template reads a values default that is neither pinned nor baselined, or a pinned default changed. If the change to the chart's values.yaml is meant, write the new default into src/lib/guardrails/chart-values.pins.json, which waits for the Security lead. If a new read is a size, a count, a storage class, a priority or a name no fence object reads, add it to src/lib/guardrails/chart-values.baseline.json with one line on why it decides nothing (AFK-7748).";

/** Per chart directory, repo-relative, per values path. */
export type ByChart<T> = Record<string, Record<string, T>>;

/** Each chart directory, repo-relative: wherever a Chart.yaml sits. */
function charts(dir = ROOT, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) charts(full, out);
    else if (name === "Chart.yaml") out.push(path.relative(ROOT, dir));
  }
  return out;
}

/** One chart's templates, by repo-relative path, with their text. */
function readTemplates(chart: string): Map<string, string> {
  const files = new Map<string, string>();
  const dir = `${chart}/templates`;
  for (const name of readdirSync(path.join(ROOT, dir)).sort()) {
    const rel = `${dir}/${name}`;
    if (statSync(path.join(ROOT, rel)).isFile()) files.set(rel, readFileSync(path.join(ROOT, rel), "utf8"));
  }
  return files;
}

/** A template cut at each `define`: the text before the first, then each helper's body by name. */
export function defineBodies(text: string): { top: string; helpers: Map<string, string> } {
  const at = [...text.matchAll(/\{\{-?\s*define\s+"([^"]+)"/g)];
  const helpers = new Map<string, string>();
  at.forEach((m, i) => helpers.set(m[1], text.slice(m.index, at[i + 1]?.index ?? text.length)));
  return { top: text.slice(0, at[0]?.index ?? text.length), helpers };
}

function includes(text: string): string[] {
  return [...new Set([...text.matchAll(/\b(?:include|template)\s+"([^"]+)"/g)].map((m) => m[1]))];
}

/** The values paths a piece of template reads, once each, as the comment above sets out. */
export function valuesReads(text: string): string[] {
  let t = text.replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, "");
  // `(.Values.a | default dict).b` reads a.b; inside out, so nesting folds.
  const folded = /\(\s*((?:\$|\.root|\(index \. 0\))?\.Values(?:\.\w+)+)\s*\|\s*default\s+\(?dict\)?\s*\)((?:\.\w+)+)/;
  for (let m = folded.exec(t); m; m = folded.exec(t)) t = t.slice(0, m.index) + m[1] + m[2] + t.slice(m.index + m[0].length);
  // `(.Values.a).b` reads a.b, and `dig "b" fallback .Values.a` or `dig "b" fallback $v` reads a.b or $v.b.
  t = t.replace(/\(\s*((?:\$|\.root)?\.Values(?:\.\w+)+)\s*\)((?:\.\w+)+)/g, "$1$2");
  t = t.replace(/\bdig\s+"(\w+)"\s+(?:"[^"]*"|[\w.-]+|\$\w+)\s+\(?\s*((?:\$|\.root)?\.Values(?:\.\w+)+|\$\w+)\s*(?:\|\s*default\s+\(?dict\)?\s*)?\)?/g, "$2.$1");
  const out = new Set<string>();
  const valuesPath = /\.Values((?:\.\w+)*)/g;
  // A variable a define assigns a path to reads it through `$v.b`, or whole where used bare.
  const assigned = /(?<!range\s+(?:\$\w+\s*,\s*)?)(\$\w+)\s*:?=\s*\(?\s*(?:\$|\.root|\(index \. 0\))?\.Values((?:\.\w+)+)\s*(?:\|\s*default\s+\(?dict\)?\s*)?\)?\s*(?=-?\}\})/g;
  const vars = new Map<string, string>();
  for (const m of t.matchAll(assigned)) vars.set(m[1], m[2].slice(1));
  let rest = t.replace(assigned, "$1 := ");
  for (const [name, p] of vars) {
    const use = new RegExp(`\\${name}((?:\\.\\w+)*)(?![\\w])`, "g");
    rest = rest.replace(use, (whole, tail: string, offset: number, all: string) => {
      if (/^\s*:?=/.test(all.slice(offset + whole.length))) return whole;
      out.add(p + tail);
      return "";
    });
  }
  for (const m of rest.matchAll(valuesPath)) out.add(m[1] ? m[1].slice(1) : "");
  return [...out].sort();
}

/** Each values path a chart's listed files read, or the helpers they include from unlisted files, with who reads it. */
export function listedReads(files: Map<string, string>, patterns: string[]): Map<string, string[]> {
  const helpers = new Map<string, { file: string; body: string }>();
  for (const [file, text] of files) for (const [name, body] of defineBodies(text).helpers) helpers.set(name, { file, body });
  const out = new Map<string, string[]>();
  const add = (paths: string[], by: string) => {
    for (const p of paths) out.set(p, [...new Set([...(out.get(p) ?? []), by])].sort());
  };
  const seen = new Set<string>();
  const follow = (text: string) => {
    for (const name of includes(text)) {
      const h = helpers.get(name);
      if (!h || seen.has(name) || guardedAmong([h.file], patterns).length > 0) continue;
      seen.add(name);
      add(valuesReads(h.body), name);
      follow(h.body);
    }
  };
  for (const file of guardedAmong([...files.keys()], patterns)) {
    const text = files.get(file)!;
    // A variable belongs to the define that assigns it.
    const { top, helpers: bodies } = defineBodies(text);
    for (const body of [top, ...bodies.values()]) add(valuesReads(body), file);
    follow(text);
  }
  return out;
}

/** The default at a values path: its subtree, or null where values.yaml has nothing there. */
export function defaultAt(values: unknown, at: string): unknown {
  let v = values;
  for (const key of at ? at.split(".") : []) {
    if (!v || typeof v !== "object" || Array.isArray(v) || !(key in v)) return null;
    v = (v as Record<string, unknown>)[key];
  }
  return v ?? null;
}

/** What the pins and baseline lack, hold twice, hold stale, or pin unlike values.yaml. */
export function valuesFaults(
  reads: Map<string, Map<string, string[]>>,
  defaults: Map<string, unknown>,
  pins: ByChart<unknown>,
  baseline: ByChart<string>,
): string[] {
  const faults: string[] = [];
  for (const chart of [...new Set([...reads.keys(), ...Object.keys(pins), ...Object.keys(baseline)])].sort()) {
    const read = reads.get(chart) ?? new Map<string, string[]>();
    const pinned = pins[chart] ?? {};
    const named = baseline[chart] ?? {};
    for (const [at, by] of [...read].sort(([a], [b]) => a.localeCompare(b))) {
      const where = `${chart}/values.yaml's ${at || "(whole)"}, read by ${by.join(", ")}`;
      if (at in pinned && at in named) faults.push(`${where}, is both pinned and baselined: keep one`);
      else if (at in pinned) {
        if (!isDeepStrictEqual(pinned[at], defaultAt(defaults.get(chart), at)))
          faults.push(`${where}, is ${JSON.stringify(defaultAt(defaults.get(chart), at))}, not its pin ${JSON.stringify(pinned[at])}`);
      } else if (!named[at]?.trim()) faults.push(`${where}, is neither pinned nor baselined with a reason`);
    }
    for (const at of [...Object.keys(pinned), ...Object.keys(named)].sort()) {
      if (!read.has(at)) faults.push(`${chart}/values.yaml's ${at} is pinned or baselined, but no listed file reads it: take it out`);
    }
  }
  return faults;
}

describe("the values defaults afk's listed chart templates read (AFK-7748)", () => {
  const patterns = parseGuardrails(readFileSync(path.join(ROOT, GUARDRAILS_PATH), "utf8"));
  const pins = JSON.parse(readFileSync(PINS, "utf8")) as ByChart<unknown>;
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as ByChart<string>;
  const reads = new Map<string, Map<string, string[]>>();
  const defaults = new Map<string, unknown>();
  for (const chart of charts().sort()) {
    const read = listedReads(readTemplates(chart), patterns);
    if (read.size === 0) continue;
    reads.set(chart, read);
    defaults.set(chart, parseYaml(readFileSync(path.join(ROOT, chart, "values.yaml"), "utf8")));
  }

  it("reads each chart's listed templates, and the helpers they include from _helpers.tpl", () => {
    // The integration chart's are its RBAC, listed since AFK-10812.
    expect([...reads.keys()]).toEqual(["deploy/cell/chart", "deploy/hub/chart", "deploy/integration/chart"]);
    expect(reads.get("deploy/cell/chart")?.get("images.envoy")).toEqual(["afk-cell.envoyImage"]);
    expect(reads.get("deploy/cell/chart")?.get("zot.mirrors")).toEqual(["deploy/cell/chart/templates/_fence.tpl"]);
    expect(reads.get("deploy/hub/chart")?.has("internalTls.enabled")).toBe(true);
  });

  it("pins every default a listed template reads, or names why it decides nothing", () => {
    expect(valuesFaults(reads, defaults, pins, baseline), HOW).toEqual([]);
  });

  it("keeps the pins and baseline sorted, so a new entry is a one-line diff", () => {
    for (const file of [pins, baseline]) {
      expect(Object.keys(file)).toEqual(Object.keys(file).sort());
      for (const entries of Object.values(file)) expect(Object.keys(entries)).toEqual(Object.keys(entries).sort());
    }
  });

  it("reads a path in each form a template writes it", () => {
    const text = [
      '{{- define "c.a" -}}',
      "{{- $g := .Values.gateway | default dict -}}{{ $g.image }} {{ dig \"port\" 80 $g }}",
      '{{ dig "storageClass" "managed-csi" (.Values.sessions | default dict) }} {{ (.Values.sessions).placement }}',
      "{{- range $registry, $m := (.Values.zot.mirrors | default dict) -}}{{ $m.url }}{{- end -}}",
      "{{ ((.Values.checks | default dict).pool | default dict).key }}",
      "{{ with .Values.network.doorPods }}{{ . }}{{ end }} {{ index $.Values.hostnames $name }}",
      "{{- end -}}",
      '{{- define "c.b" -}}',
      "{{- $z := .Values.zot.hostname | lower }}{{ $z }} {{ (index . 0).Values.platformPriority }} {{ .root.Values.cloud }}",
      "{{/* .Values.comment is no read */}}",
      "{{- end -}}",
    ].join("\n");
    expect(valuesReads(text)).toEqual([
      "checks.pool.key",
      "cloud",
      "gateway.image",
      "gateway.port",
      "hostnames",
      "network.doorPods",
      "platformPriority",
      "sessions.placement",
      "sessions.storageClass",
      "zot.hostname",
      "zot.mirrors",
    ]);
  });

  it("fails on a changed default, a new read, a read through an unlisted helper, and a stale entry", () => {
    const chart = new Map([
      ["c/templates/_helpers.tpl", '{{- define "c.image" -}}{{ .Values.images.envoy }}{{- end -}}\n{{- define "c.other" -}}{{ .Values.size }}{{- end -}}'],
      ["c/templates/policy.yaml", '{{ include "c.image" . }} {{ .Values.network.denyCidrs }} {{ .Values.replicas }}'],
    ]);
    const read = new Map([["c", listedReads(chart, ["c/templates/policy.yaml"])]]);
    const values = new Map([["c", { images: { envoy: "envoy@sha256:b" }, network: { denyCidrs: ["10.0.0.0/8"] } }]]);
    expect(
      valuesFaults(
        read,
        values,
        { c: { "images.envoy": "envoy@sha256:a", "network.denyCidrs": ["10.0.0.0/8"] } },
        { c: { size: "a size" } },
      ),
    ).toEqual([
      'c/values.yaml\'s images.envoy, read by c.image, is "envoy@sha256:b", not its pin "envoy@sha256:a"',
      "c/values.yaml's replicas, read by c/templates/policy.yaml, is neither pinned nor baselined with a reason",
      "c/values.yaml's size is pinned or baselined, but no listed file reads it: take it out",
    ]);
  });
});
