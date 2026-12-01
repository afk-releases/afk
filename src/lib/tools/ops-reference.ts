import { getDocVersion, listDocVersions, latestDocVersion } from "../store/bound/doc-versions";
import { opsPolicyFor } from "../store/bound/docs";
import { getOpsReferenceRead } from "../store/bound/ops-reference";
import { currentRules } from "../redaction-rules";
import { redactText } from "../redaction";
import { DIFF_CAP, diffText } from "./doc-history";

/**
 * What `read_reference_changes` hands the Security lead (AFK-6984): the
 * versions of its product's Ops reference that the last wake carried, after
 * `fromVersion` up to `readVersion`, each diffed against the one before as
 * `doc_history` diffs them, its text redacted whole first. The diffs together
 * are cut at `DIFF_CAP`, past which a version is listed without its diff and
 * the lead reads it with `doc_history`. Beside them, the accepted Ops policy
 * to read them against, and how far the reference has moved since the wake.
 */
export async function referenceChanges(productId: string): Promise<Record<string, unknown>> {
  const read = await getOpsReferenceRead(productId);
  if (!read) return { note: "No wake has carried a version of this product's Ops reference yet: there is nothing to read." };
  const { documentId, fromVersion, readVersion } = read;
  const metas = (await listDocVersions(documentId, { before: readVersion + 1, limit: readVersion - fromVersion })).versions.reverse();
  const rules = await currentRules();
  let previous = fromVersion > 0 ? ((await getDocVersion(documentId, fromVersion))?.content ?? "") : "";
  let budget = DIFF_CAP;
  let cut = false;
  const versions: Record<string, unknown>[] = [];
  for (const meta of metas) {
    const row = { version: meta.version, kind: meta.kind, at: meta.at, ...(meta.writerSessionId ? { writtenBy: meta.writerSessionId } : {}), added: meta.added, removed: meta.removed };
    if (cut) {
      versions.push(row);
      continue;
    }
    const v = await getDocVersion(documentId, meta.version);
    const text = v?.content ?? "";
    const diff = diffText(redactText(previous, rules).text, redactText(text, rules).text);
    previous = text;
    if (diff.cut || diff.text.length > budget) {
      cut = true;
      versions.push(row);
      continue;
    }
    budget -= diff.text.length;
    versions.push({ ...row, diff: diff.text });
  }
  const policy = await opsPolicyFor(productId);
  const latest = await latestDocVersion(documentId);
  return {
    documentId,
    from: fromVersion,
    to: readVersion,
    versions,
    ...(cut
      ? { note: `The diffs are cut at ${DIFF_CAP} characters together: a version listed without one is read with doc_history (doc_id ${documentId}, \`to\` the version), or whole with read_doc's version.` }
      : {}),
    policy: policy ? { documentId: policy.id, acceptedAt: policy.acceptedAt } : null,
    ...(latest && latest.version > readVersion ? { newer: `The reference has ${latest.version - readVersion} version(s) past ${readVersion}, which the next wake carries.` } : {}),
  };
}
