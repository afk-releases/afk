import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "../../..");
/** What deploy/cluster-base/install.sh reads outside its own directory, as job-sources.json's set for it names. */
const BESIDE = ["deploy/delivery.sh", "deploy/copy/sources.sh", "deploy/cell/deliverer.yaml", "deploy/terraform/throwaway/providers.json"];
/** The sources lists deploy/cluster-base/install.sh fetches by (AFK-14793). */
export const BUNDLE_LISTS = ["deploy/copy/sources.json", "deploy/cluster-base/sources.json"];
/** The sources list deploy/hub/install.sh fetches OpenBao's chart by (AFK-14803). */
export const HUB_LISTS = ["deploy/copy/sources.json"];
/** What deploy/hub/install.sh reads outside its own directory, as job-sources.json's set for it names. */
const HUB_BESIDE = ["deploy/delivery.sh", "deploy/copy/sources.sh", "deploy/cell/zot-copy.py", "docs/INSTALL.md"];

type Source = { name: string; url: string; sha256: string };

/**
 * Fixture sources for `tree`, a copy of afk's tree (AFK-14793): every file
 * the checkout's `lists` name, BUNDLE_LISTS unless named, written into
 * `charts`, and the tree's lists naming each at its own sha256. A chart is a
 * line naming it, and agent-sandbox's manifest names the controller at
 * `sandboxTag`, the pinned version where unset.
 */
export function fixtureSources(tree: string, charts: string, o: { sandboxTag?: string; lists?: string[] } = {}): void {
  mkdirSync(charts, { recursive: true });
  for (const rel of o.lists ?? BUNDLE_LISTS) {
    const listed = (JSON.parse(readFileSync(path.join(ROOT, rel), "utf8")) as Source[]).map((s) => {
      const body = s.name.startsWith("sandbox-with-extensions-")
        ? `        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${o.sandboxTag ?? s.name.replace(/^sandbox-with-extensions-(.*)\.yaml$/, "$1")}\n`
        : `a chart: ${s.name}\n`;
      writeFileSync(path.join(charts, s.name), body);
      return { ...s, sha256: createHash("sha256").update(body).digest("hex") };
    });
    writeFileSync(path.join(tree, rel), JSON.stringify(listed));
  }
}

/**
 * A tree of deploy/cluster-base/install.sh's own under `dir`, for tests that
 * run the real script with no network (AFK-14793), with fixtureSources'
 * files in its `charts` directory, which the script takes as
 * AFK_CHARTS_DIR. `env` is what the run adds to its environment.
 */
export function bundleTree(dir: string, o: { sandboxTag?: string } = {}): { install: string; charts: string; env: { AFK_CHARTS_DIR: string } } {
  const tree = path.join(dir, "tree");
  const charts = path.join(dir, "charts");
  cpSync(path.join(ROOT, "deploy/cluster-base"), path.join(tree, "deploy/cluster-base"), { recursive: true });
  for (const rel of BESIDE) {
    mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
    cpSync(path.join(ROOT, rel), path.join(tree, rel));
  }
  fixtureSources(tree, charts, o);
  return { install: path.join(tree, "deploy/cluster-base/install.sh"), charts, env: { AFK_CHARTS_DIR: charts } };
}

/**
 * A tree of deploy/hub/install.sh's own under `dir` (AFK-14803), as
 * bundleTree is the bundle's: the hub's directory and what its set names
 * beside it, with HUB_LISTS' fixture files in `charts`, which the script
 * takes as AFK_CHARTS_DIR, so a run fetches OpenBao's chart from no network.
 */
export function hubTree(dir: string): { install: string; charts: string; env: { AFK_CHARTS_DIR: string } } {
  const tree = path.join(dir, "tree");
  const charts = path.join(dir, "charts");
  cpSync(path.join(ROOT, "deploy/hub"), path.join(tree, "deploy/hub"), { recursive: true });
  for (const rel of HUB_BESIDE) {
    mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
    cpSync(path.join(ROOT, rel), path.join(tree, rel));
  }
  fixtureSources(tree, charts, { lists: HUB_LISTS });
  return { install: path.join(tree, "deploy/hub/install.sh"), charts, env: { AFK_CHARTS_DIR: charts } };
}
