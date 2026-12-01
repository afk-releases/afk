import { restoreRoleWithdrawals } from "./store/bound/deferred-questions";
import { setSetting } from "./store/bound/settings";
import { log } from "./log";

/**
 * The stored questions a by-hand end of a standing role's session withdrew,
 * put back once (AFK-1018). Until AFK-1018, `endByHand` withdrew every open
 * stored question with no todo, a role's pass's among them, though the role
 * answers as the role and its pass's record still read them as asked, so no
 * later pass raised them again. On 14 Oct that took one UX pass's five off
 * a product's deck. The rule now keeps a role's questions; this applies it
 * to what was withdrawn before it, by the reason the old rule wrote rather
 * than by id.
 *
 * Claimed under one setting written only where it is absent, so it runs on
 * the first boot of the release carrying it and never again. What came back
 * is an Inbox card at once, as every stored question is since AFK-1905.
 */
export const ROLE_QUESTION_RESTORE_KEY = "role_question_restore";

/** The reason `endByHand` wrote on what it withdrew. */
export const BY_HAND_WITHDRAWN = "the user ended the session that asked it";

/** Run the restore, once ever: the questions it put back, or null where an earlier boot already ran it. */
export async function restoreRoleQuestions(now = new Date()): Promise<{ id: string; productId: string }[] | null> {
  if (!await setSetting(ROLE_QUESTION_RESTORE_KEY, now.toISOString(), { ifAbsent: true })) return null;
  const restored = await restoreRoleWithdrawals(BY_HAND_WITHDRAWN);
  if (restored.length > 0) {
    log.info("role-question-restore", `role question restore: ${restored.length} stored question(s) put back (${restored.map((q) => q.id).join(", ")})`);
  }
  return restored;
}
