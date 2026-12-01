/**
 * How the release-image scan writes an image's config and attestations for
 * the public guard (AFK-12416): a line per field, the SBOM less the
 * inventory the image's layers already hold.
 */

/** A JSON value as `field = value` lines, a field as dotted keys and `[n]`, each value as JSON writes it. */
export function flatten(value: unknown, at = "", out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v, i) => flatten(v, `${at}[${i}]`, out));
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) flatten(v, at ? `${at}.${k}` : k, out);
  else out.push(`${at} = ${JSON.stringify(value)}`);
  return out;
}

/** The field a `flatten` line names: what comes before its first ` = `. */
export const fieldOf = (line: string) => line.slice(0, Math.max(0, line.indexOf(" = ")));

/** What an in-toto statement attests, as the file it is read into. */
export function attestationName(predicateType: string | undefined, i: number): string {
  if (predicateType?.startsWith("https://slsa.dev/provenance")) return "provenance";
  if (predicateType?.startsWith("https://spdx.dev/")) return "sbom";
  return `attestation-${i}`;
}

/** What an SPDX SBOM lists of the image's own files and packages, which its layers say and its base's public layers hold. */
const SBOM_INVENTORY = ["packages", "files", "relationships", "hasExtractedLicensingInfos"];

/**
 * An SBOM statement less its inventory (`SBOM_INVENTORY`): its subject and
 * document fields, which the build writes, are read; a package's or a
 * file's name and checksum are what the layers, read in full, already hold,
 * and the base's are public.
 */
export function sbomOwn(statement: unknown): unknown {
  const s = statement as { predicate?: Record<string, unknown> } | null;
  if (!s?.predicate) return statement;
  return { ...s, predicate: Object.fromEntries(Object.entries(s.predicate).filter(([k]) => !SBOM_INVENTORY.includes(k))) };
}

