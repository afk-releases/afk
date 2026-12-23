import { getDocVersion, latestDocVersion } from "./store/bound/doc-versions";

/**
 * Which version of an artefact a send or a Publish press takes (AFK-14486,
 * AFK-14935): one decision, read by the review route and the publish route
 * alike, so the dialog that draws a version's diagrams and the press that
 * publishes it never name two different versions.
 */

/** A version of the artefact as it was written, or null where it has none by that number that was an artefact's. */
export async function artefactVersion(id: string, version: number) {
  const v = await getDocVersion(id, version);
  return v && v.artefact && v.kind !== "delete" && v.kind !== "purge" ? v : null;
}

/** The artefact's newest version, or null where it has none or its newest is a delete. */
export async function newestArtefactVersion(id: string) {
  const latest = await latestDocVersion(id);
  return latest ? await artefactVersion(id, latest.version) : null;
}
