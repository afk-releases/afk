import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CHART_PATH, CHART_YAML, shippedFilesOf } from "./chart-version";

/**
 * What the charts carrying the cell agent hold of its source, against the
 * 1 MiB Kubernetes holds a ConfigMap and Helm's release Secret to (AFK-4569).
 * Helm keeps a release as JSON holding the chart's templates and files
 * base64-encoded beside the rendered manifest, gzipped and base64-encoded
 * again, so the source counts twice there. The first chart past either
 * ceiling fails every upgrade of it: each cell agent's self-upgrade, and
 * every install of integration.
 *
 * The agent that packages a release stamps the agent's own image into the
 * chart (AFK-4677), and the chart holds none of the source and renders no
 * agent without it (AFK-7337), so it is held to the line with the image
 * stamped.
 *
 * In pure Node, so it runs where helm doesn't, as in the lander's container.
 * The manifest is stood in for by {@link templatesOf}, which reads above
 * what helm stores; AFK-4569's proof set it beside helm's own.
 */

const ROOT = path.resolve(__dirname, "../../..");
const MiB = 1024 * 1024;
/** Well under the ceiling, so the guard fails weeks before a chart does. */
const LINE = 768 * 1024;
/** What a stamping agent writes into the chart's values (AFK-4677): any release's tag and digest are this long. */
const STAMPED = `afk/agent:${"0".repeat(12)}@sha256:${"0".repeat(64)}`;

const CHART_TEXT = readFileSync(path.join(ROOT, CHART_YAML), "utf8");
const SHIPPED = shippedFilesOf(CHART_TEXT);

/** Every file of a chart's directory, by its path in the chart, as `helm package` takes it (its .helmignore's patterns are suffixes here). */
function chartFiles(dir: string): Map<string, Buffer> {
  const ignored = (() => {
    try {
      return readFileSync(path.join(dir, ".helmignore"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    } catch {
      return [];
    }
  })();
  const out = new Map<string, Buffer>();
  const walk = (rel: string) => {
    for (const name of readdirSync(path.join(dir, rel))) {
      const r = rel ? `${rel}/${name}` : name;
      if (r === ".helmignore" || ignored.some((p) => p.startsWith("*") && name.endsWith(p.slice(1)))) continue;
      if (statSync(path.join(dir, r)).isDirectory()) walk(r);
      else out.set(r, readFileSync(path.join(dir, r)));
    }
  };
  walk("");
  return out;
}

/** The bytes Helm's release Secret holds for a chart of `files`, rendered as `manifest`. */
function releaseBytes(files: Map<string, Buffer>, manifest: string): number {
  const b64 = (b: Buffer) => b.toString("base64");
  const entries = [...files].filter(([n]) => n !== "Chart.yaml" && n !== "values.yaml");
  const release = {
    name: "afk-cell",
    chart: {
      metadata: files.get("Chart.yaml")?.toString("utf8"),
      templates: entries.filter(([n]) => n.startsWith("templates/")).map(([name, b]) => ({ name, data: b64(b) })),
      values: files.get("values.yaml")?.toString("utf8"),
      files: entries.filter(([n]) => !n.startsWith("templates/")).map(([name, b]) => ({ name, data: b64(b) })),
    },
    config: {},
    manifest,
  };
  return gzipSync(Buffer.from(JSON.stringify(release)), { level: 9 }).toString("base64").length;
}

/**
 * What stands in for a chart's rendered manifest: every template's text,
 * twice. A template's loops and includes can render more than its text, as
 * integration's do (44 KB of templates rendered 56 KB on 3 Nov 2026), and
 * twice the text reads above every render of either chart so far.
 */
const templatesOf = (files: Map<string, Buffer>) => {
  const text = [...files].filter(([n]) => n.startsWith("templates/")).map(([, b]) => b.toString("utf8")).join("\n---\n");
  return `${text}\n---\n${text}`;
};
const pct = (n: number) => `${n} B (${((100 * n) / MiB).toFixed(1)}% of 1 MiB)`;

describe("what the charts carrying the cell agent hold of its source (AFK-4569)", () => {
  it("keeps afk-cell's release, as a stamping agent packages it, holding none of the source and under the line (AFK-4677)", () => {
    const files = chartFiles(path.join(ROOT, CHART_PATH));
    const values = files.get("values.yaml")!.toString("utf8");
    expect(values).toMatch(/^agentImage: ""$/m);
    files.set("values.yaml", Buffer.from(values.replace(/^agentImage: ""$/m, `agentImage: "${STAMPED}"`)));
    expect([...files.keys()].filter((n) => n.startsWith("files/")), "afk-cell's chart carries the agent's source").toEqual([]);
    for (const [name, b] of files) for (const f of SHIPPED) expect(b.includes(readFileSync(path.join(ROOT, f)).subarray(0, 4096)), `${name} holds ${f}`).toBe(false);
    const release = releaseBytes(files, templatesOf(files));
    console.info(`AFK-4677 afk-cell's release with the agent's image ${pct(release)}`);
    expect(release).toBeLessThan(LINE);
  });

  it("keeps integration's release, whose slim cell runs the agent from the hub image, under the line", () => {
    const dir = path.join(ROOT, "deploy/integration/chart");
    const files = chartFiles(dir);
    expect([...files.keys()].filter((n) => n.startsWith("files/")), "integration's chart carries the agent's source").toEqual([]);
    expect(readFileSync(path.join(dir, "templates/cell.yaml"), "utf8")).toMatch(/command: \[node, \/app\/cell-agent\/agent\.mts\]/);
    expect(readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8")).toMatch(/^COPY --from=build \/src\/cell-agent\/\*\.mts \.\/cell-agent\/$/m);
    const release = releaseBytes(files, templatesOf(files));
    console.info(`AFK-4569 integration's release ${pct(release)}`);
    expect(release).toBeLessThan(LINE);
  });
});
