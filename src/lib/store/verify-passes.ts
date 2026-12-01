import type { PgDb } from "./connection";
import type { Verification } from "../domain/chrome-status";

/** What the Verify gate lets a Do's branch through on: a passed round, by id, with the round and the head it passed. */
export type VerifyPass = Pick<Verification, "id" | "round" | "headSha">;

/**
 * A change as the gate matches it: the patch-id of its diff from where it
 * leaves main, the sha256 of its commit messages from there (AFK-2716), and
 * the head that carries it.
 */
export interface ChangeKey {
  patchId: string;
  messagesId: string;
  head: string;
}

/**
 * The Verify gate's match (AFK-2006), stated once (AFK-2558): whether a round
 * on a todo's repo was of this change. By its patch-id and its commit
 * messages, or on the very head the branch is at, since the same commit
 * carries the same bytes; the head is what keeps a pass recorded before
 * AFK-2103, whose patch-id is `--stable`'s. A Verify judges every commit's
 * message too (AFK-2229), so a pass holds only for the messages it read
 * (AFK-2716): a rebase keeps them and holds, while a reword, a squash or an
 * added commit needs a new round. A round recorded before AFK-2716 has no
 * messages to match, and holds by its patch-id as it did; every round since
 * records them (`createVerification` takes them), so none is null again.
 * The gate (`verify-gate.ts`) and the ask (`askVerify`) both read it, so the
 * ask can't say "already passed" while the gate refuses. Whether the round
 * passed is the gate's read below, of passes alone.
 */
export function passHolds(change: ChangeKey): (v: Pick<Verification, "patchId" | "messagesId" | "headSha">) => boolean {
  return (v) => v.headSha === change.head || (v.patchId === change.patchId && (v.messagesId === null || v.messagesId === change.messagesId));
}

/**
 * The Verify gate's one read of the store (AFK-2006): every pass on this
 * todo's repo, newest first, which the gate matches with `passHolds`.
 * Guardrail code, listed in `.afk/guardrails.yaml`, so a change that loosened
 * the match or the read waits for an approver; the rest of a round's record
 * is `verifications.ts`'s.
 */
export function makeVerifyPasses(db: PgDb) {
  return {
    /** Every passed round on this todo's repo, newest ended first, with the patch-id, messages and head the match reads. */
    async passesOn(todoId: string, repoName: string): Promise<(VerifyPass & Pick<Verification, "patchId" | "messagesId">)[]> {
      const rows = (await db
        .prepare("SELECT id, round, head_sha, patch_id, messages_id FROM verifications WHERE todo_id = ? AND repo_name = ? AND state = 'passed' ORDER BY ended_at DESC")
        .all(todoId, repoName)) as { id: string; round: number; head_sha: string; patch_id: string; messages_id: string | null }[];
      return rows.map((r) => ({ id: r.id, round: Number(r.round), headSha: r.head_sha, patchId: r.patch_id, messagesId: r.messages_id }));
    },
  };
}
