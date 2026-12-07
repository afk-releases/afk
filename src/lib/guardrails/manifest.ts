import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";

/**
 * The guardrail manifest (AFK-1004, ADR 0081): `.afk/guardrails.yaml`, the
 * files of a repo that fence its sessions, so a landing that changes one is
 * held for the Security lead's verdict under the product's Security
 * standard. The lander reads main's copy, never the branch's, so a branch
 * can't unlist what it changes; and the manifest is always a guardrail file
 * itself, as are the two allowlists the lander's own guards read from main
 * and the checks file (`ALWAYS_GUARDED`), whether or not main has a manifest
 * (AFK-4860, AFK-9937).
 *
 * ```yaml
 * paths:
 *   - src/lib/guardrails/**
 *   - plugin/afk/hooks/register.js
 * ```
 *
 * `**` matches across directories, `*` and `?` within one name.
 */

export const GUARDRAILS_PATH = ".afk/guardrails.yaml";

/**
 * What every repo of a held product guards, manifest or none (AFK-4860): the
 * manifest, gitleaks' allowlist and the public guard's (`PUBLISHED_FILE`),
 * so no repo starts with either allowlist open to a change only its Verify
 * reads; and the checks file (AFK-9937), since a landing of a held product
 * runs the checks its branch declares.
 */
export const ALWAYS_GUARDED = [GUARDRAILS_PATH, ".gitleaks.toml", ".afk/published", ".afk/checks.yaml"];

/** The patterns a manifest lists. Throws on one that doesn't parse, or names no paths. */
export function parseGuardrails(text: string): string[] {
  const doc = parseYaml(text) as unknown;
  const paths = (doc as { paths?: unknown } | null)?.paths;
  if (!Array.isArray(paths) || paths.length === 0) throw new Error(`${GUARDRAILS_PATH} lists its guardrail files under \`paths\``);
  return paths.map((p, i) => {
    if (typeof p !== "string" || !p.trim()) throw new Error(`${GUARDRAILS_PATH}: paths[${i}] is not a path`);
    return p.trim().replace(/^\.\//, "");
  });
}

/** One pattern as a whole-path regular expression. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      // `**/` is any number of directories, none included; a trailing `**` is anything.
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * Whether a manifest's patterns hold a path, `ALWAYS_GUARDED` always held:
 * the patterns compiled once, for a caller that asks of many paths in turn
 * (AFK-13355).
 */
export function guardedBy(patterns: string[]): (path: string) => boolean {
  const res = patterns.map(globToRegExp);
  return (p) => ALWAYS_GUARDED.includes(p) || res.some((r) => r.test(p));
}

/** The paths among `paths` a manifest's patterns hold, `ALWAYS_GUARDED` always among them. */
export function guardedAmong(paths: string[], patterns: string[]): string[] {
  return paths.filter(guardedBy(patterns));
}

/**
 * The digest a yes binds to: the guardrail files' diff with what a rebase
 * onto a moved main changes and the change doesn't (blob ids, hunk line
 * numbers) left out, so a rebase keeps the yes and any edit loses it.
 */
export function guardrailDigest(diff: string): string {
  const norm = diff
    .split("\n")
    .filter((l) => !l.startsWith("index "))
    .map((l) => (l.startsWith("@@") ? l.replace(/^@@ [^@]* @@/, "@@") : l))
    .join("\n");
  return createHash("sha256").update(norm).digest("hex");
}
