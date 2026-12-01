import { log } from "../log";
import { outsideRequest } from "../request-note";
import { outsideCount } from "../store/connection";
import { outsideReads } from "../store/reads";
import { readConnectionCredential } from "./credential";
import { placeRepos } from "./place";

/**
 * How many repos each reader App connection was bound to (AFK-9812), for
 * its installation's row under Apps and integrations. The count is in the
 * credential afk keeps, which a look never reads: the look takes what is
 * kept here and starts the read of any missing off the request
 * (Verification standard 2.7, 2.23). A key is written under a new ref at
 * every change, so a count kept by its ref never goes stale.
 */

const g = globalThis as { __afkReaderRepoCounts?: Map<string, number>; __afkReaderCountReads?: Set<string> };
const counts = () => (g.__afkReaderRepoCounts ??= new Map());
const reading = () => (g.__afkReaderCountReads ??= new Set());

/** The count kept for this credential, or null where none is yet, with its read started off the look. */
export function readerRepoCount(credentialRef: string): number | null {
  const kept = counts().get(credentialRef);
  if (kept !== undefined) return kept;
  if (!reading().has(credentialRef)) {
    reading().add(credentialRef);
    outsideReads(() =>
      outsideRequest(() =>
        outsideCount(
          () =>
            void readConnectionCredential(credentialRef)
              .then((k) => void counts().set(credentialRef, placeRepos(k.repos ?? "").length))
              .catch((e) => log.warn("reader-counts", "a reader connection's repo count wasn't read", (e as Error).message))
              .finally(() => reading().delete(credentialRef)),
        ),
      ),
    );
  }
  return null;
}

/** Forget every count, so a test reads again. */
export function forgetReaderCountsForTests(): void {
  counts().clear();
  reading().clear();
}
