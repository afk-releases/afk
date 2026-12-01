import type { DocHistoryRow, DocVersionMeta } from "./domain/documents";
import type { RoleScope } from "./domain/jobs";
import type { Sight } from "./sight";
import { seesOwner } from "./sight";
import { placeOfRow } from "./reach";
import { sessionResolver } from "./todo-maps";
import { sessionFor } from "./ref-sight";
import { currentRules } from "./redaction-rules";
import { redactText } from "./redaction";

/**
 * A document's History as a person reads it (AFK-1974), beside the
 * `doc_history` a session reads (`tools/doc-history.ts`): each version
 * names who wrote it and where it was written, and a reader is sent only
 * the versions written at a scope they hold a role at. A version keeps the
 * owner it was written under, so text written before a document moved to a
 * reader's product stays with the place it was written at.
 */

const ownerKey = (v: DocVersionMeta) => `${v.productId}|${v.clientId}|${v.todoId}|${v.sessionId}`;

/** The rows of a page of versions, each with the scope it was written at; one look-up per owner and per writer. */
export async function historyRows(versions: DocVersionMeta[]): Promise<DocHistoryRow[]> {
  const who = sessionResolver();
  const scopes = new Map<string, Promise<RoleScope | null>>();
  const scopeOf = (v: DocVersionMeta) => {
    const key = ownerKey(v);
    let held = scopes.get(key);
    if (!held) {
      held = placeOfRow(v).then((place) =>
        place?.productId ? { kind: "product", id: place.productId } : place?.clientId ? { kind: "client", id: place.clientId } : null,
      );
      scopes.set(key, held);
    }
    return held;
  };
  return Promise.all(
    versions.map(async (v) => ({
      version: v.version,
      kind: v.kind,
      at: v.at,
      title: v.title,
      folder: v.folder,
      added: v.added,
      removed: v.removed,
      // A found version is the text a write found, which nobody is recorded as writing.
      writtenBy: v.kind === "found" ? null : await who(v.writerSessionId),
      acceptedBy: v.personName ? { id: v.personId, name: v.personName } : null,
      scope: await scopeOf(v),
    })),
  );
}

/** Whether the reader may see a version: one written at a scope they hold a role at. */
export function seesVersion(row: DocHistoryRow, sight: Sight): boolean {
  return seesOwner(sight, row.scope);
}

/** A row as the reader is sent it: its writer said, not named, where the reader can't see the session, and its scope taken out. */
export function rowFor(row: DocHistoryRow, sight: Sight): DocHistoryRow {
  const { scope: _scope, ...rest } = row;
  return rest.writtenBy ? { ...rest, writtenBy: sessionFor(rest.writtenBy, sight) } : rest;
}

/** A version's text through the redaction rules a transcript is read through, since a version keeps what a later edit took out. */
export async function redactedText(text: string): Promise<string> {
  return redactText(text, await currentRules()).text;
}
