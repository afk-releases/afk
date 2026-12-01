import { parse as parseYaml } from "yaml";

/**
 * The value at a dotted path in a YAML (or JSON) document, as a string; null
 * where it isn't there. `backOffice.tag` in `backOffice: { tag: "3f2a…" }`.
 */
export function valueAt(text: string, dotted: string): string | null {
  let at: unknown = parseYaml(text);
  for (const key of dotted.split(".")) {
    if (!at || typeof at !== "object" || Array.isArray(at)) return null;
    at = (at as Record<string, unknown>)[key];
  }
  return typeof at === "string" || typeof at === "number" ? String(at).trim() : null;
}
