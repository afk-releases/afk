import { createHash } from "node:crypto";
import type { ChangeItem } from "../domain/declared-tools";

/**
 * `kubectl diff`'s output read as change items (AFK-11079): a leaf that the
 * Kubernetes and Helm adapters both take, so Helm's diff reading loads none
 * of the Kubernetes adapter.
 */

/** Fields that change on every apply and say nothing about the version. */
const NOISE = /^\s*[-+]\s*(generation|resourceVersion|uid|creationTimestamp|deployment\.kubernetes\.io\/revision|kubectl\.kubernetes\.io\/last-applied-configuration):/;

/** A changed line that moves an image or a digest. */
const IMAGE_LINE = /\bimage:|sha256:[0-9a-f]/;

/**
 * A resource's changed lines with its image and digest changes first, in
 * their order, and the rest after: every line is kept for the judge, and a
 * card that folds a long item never folds the image away (AFK-1207).
 */
export function imageFirst(lines: string[]): string[] {
  return [...lines.filter((l) => IMAGE_LINE.test(l)), ...lines.filter((l) => !IMAGE_LINE.test(l))];
}

/** A CustomResourceDefinition's lines a judge reads: its group, scope, and each version's name and whether it is served and stored. */
const CRD_KEPT = /^[-+]\s*(group|scope|served|storage):|^[-+]\s*-?\s*name: v\d/;

/** Past this many lines a CustomResourceDefinition's schema is counted rather than listed. */
const CRD_LISTED = 200;

/**
 * A CustomResourceDefinition's changed lines without its schema: a new
 * one's OpenAPI schema runs to thousands of lines (Envoy Gateway's to
 * 1.5 MB), so a fresh cluster's bundle came to a change set past what a
 * confirming call takes (AFK-2146). Past CRD_LISTED lines, those the
 * judge reads stay, and the rest are counted and bound by their digest,
 * so a change to the schema still changes the change set.
 */
export function crdDetail(lines: string[]): string[] {
  const kept = lines.filter((l) => CRD_KEPT.test(l));
  const rest = lines.filter((l) => !CRD_KEPT.test(l));
  if (rest.length <= CRD_LISTED) return lines;
  const digest = createHash("sha256").update(rest.join("\n")).digest("hex");
  return [...kept, `  … ${rest.length} more changed lines of its schema, sha256 ${digest}`];
}

/** `kubectl diff`'s unified diff, as one item per resource with every changed line. */
export function parseKubectlDiff(out: string, namespace: string): ChangeItem[] {
  const items: ChangeItem[] = [];
  let current: ChangeItem | null = null;
  for (const line of out.split("\n")) {
    const head = /^diff -u -N \S+\/([^/\s]+)\s/.exec(line);
    if (head) {
      // `apps.v1.Deployment.<ns>.<name>`, `v1.Service.<ns>.<name>`, or a
      // cluster-scoped `apiextensions.k8s.io.v1.CustomResourceDefinition..acme.cert-manager.io`,
      // whose name has dots of its own: the kind is the first capitalised part.
      const parts = head[1].split(".");
      const at = parts.findIndex((p) => /^[A-Z]/.test(p));
      const kind = parts[at];
      const name = parts.slice(at + 2).join(".");
      current = { adapter: "workload", what: `${kind}/${name}`, where: namespace, from: "running", to: "changed", detail: [] };
      items.push(current);
      continue;
    }
    if (!current || line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@")) continue;
    if (/^[-+]/.test(line) && !NOISE.test(line)) {
      current.detail!.push(line.replace(/\s+$/, ""));
      if (/^-\s*apiVersion:/.test(line)) current.from = "running";
    }
    if (/^\+apiVersion:/.test(line) && current.detail!.filter((d) => d.startsWith("-")).length === 0) {
      current.from = null;
      current.to = "new";
    }
  }
  return items
    .filter((i) => (i.detail?.length ?? 0) > 0 || i.from === null)
    .map((i) => ({ ...i, detail: i.what.startsWith("CustomResourceDefinition/") ? crdDetail(i.detail ?? []) : imageFirst(i.detail ?? []) }));
}
