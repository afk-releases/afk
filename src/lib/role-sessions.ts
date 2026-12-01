import { currentDeckForProduct } from "./store/bound/decks";
import { sessionWarmth } from "./store/bound/sessions";
import { type RoleJob } from "./domain/jobs";
import { isLiveStatus, isRoleJob, type HarnessSession, type WakeJob, type WakeOwner } from "./domain/sessions";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import type { PlatformText } from "./platform-text";
import { ROLE_COPY } from "./role-copy";
import { originRef } from "./session-rows";
import { OPS_POLICY_TOOL } from "./transcript";
import { standingIn } from "./wakes";

/**
 * A standing role's live session, as the live map holds it (AFK-5220, SM3
 * of AFK-5132's plan): below the manager, so whatever asks whether a role
 * is live, or hands its work to the one that is, reads it here rather than
 * through `session-manager.ts`. Nothing here keeps state.
 */
/**
 * The context, in tokens, past which a role session is started fresh
 * however recently it stopped (AFK-700). A fresh one starts near 57k; one
 * revived at 600k paid $5–6 to say anything (AFK-594).
 */
export const ROLE_WARM_CONTEXT = 250_000;

export class LiveRoles {
  /** `message`, behind `standInNote` where `reach` swapped `filer` for a stand-in or a fresh session of its role. */
  async standInFor(filer: HarnessSession, reached: HarnessSession, message: PlatformText): Promise<PlatformText> {
    if (filer.id === reached.id) return message;
    const job = reached.job;
    const role = isRoleJob(job) ? ROLE_COPY[job].self : "role";
    return standingIn(await originRef(filer) ?? JSON.stringify(filer.title), role, message);
  }

  /**
   * The live session of `job` for `owner`, if any, read from the live map —
   * never `sessions.status` (ADR 0003, ADR 0028): a row can claim `running`
   * long after the process pumping it has died. `wakeRole`'s one guard, and
   * every other role wake's (AFK-343 adopts this rather than write a second
   * reader) — and, since AFK-380, what `wakeRole`'s `replaceIfLive` ends
   * rather than merely tests.
   *
   * `hearsForRole` passes over a session that is full (AFK-1738): `reach`'s
   * stand-in, which then starts a fresh session of the role beside it. So a
   * role can have two sessions live, and every other reader still gets the
   * first live, full or not: `liveRoleSession` asks only whether the role
   * is live, the `tell` door and the ops manager's readers hand work to the
   * one they find, and the stage keeps following the product manager it
   * already showed. `wakeRole`'s guard reads every live session instead
   * (`findLiveRoleSessions`), and a scheduled pass's only the passes of its
   * own kind (AFK-9568), so a pass can be live beside another session of
   * its role too. `passOver` skips a session a route may not tell, one
   * whose own open question waits on the asker (AFK-10277).
   */
  async findLiveRoleSession(
    owner: WakeOwner,
    job: WakeJob,
    opts: { hearsForRole?: boolean; passOver?: (live: LiveSessionFace) => boolean } = {},
  ): Promise<LiveSessionFace | undefined> {
    return (await this.findLiveRoleSessions(owner, job, opts, 1))[0];
  }

  /**
   * Every live session of `job` for `owner`, as `findLiveRoleSession` reads
   * the first (AFK-7160): a wake that replaces the role's session reads each
   * of the two that `hearsForRole` can leave live, so it never starts beside
   * one it may not end. At most `limit`.
   */
  async findLiveRoleSessions(
    owner: WakeOwner,
    job: WakeJob,
    opts: { hearsForRole?: boolean; passOver?: (live: LiveSessionFace) => boolean } = {},
    limit = Infinity,
  ): Promise<LiveSessionFace[]> {
    const found: LiveSessionFace[] = [];
    for (const live of liveSessions.live.values()) {
      if (found.length >= limit) break;
      if (!isLiveStatus(live.status) || opts.passOver?.(live)) continue;
      const row = await live.identity();
      if (row?.altitude === owner.altitude && row.attachId === owner.id && row.job === job) {
        if (opts.hearsForRole && !(owner.altitude === "product" && isRoleJob(job) && (await this.hearsForRole(live, owner.id, job)))) continue;
        found.push(live);
      }
    }
    return found;
  }

  /**
   * Whether a live role session may hear what is meant for its role
   * (AFK-1738): it holds under `ROLE_WARM_CONTEXT`, the ceiling past which
   * `roleWarm` refuses a revive, or it is the product manager presenting the
   * product's open sitting, the one session a sitting's stage follows
   * (AFK-449). A product manager only assembling is not excepted.
   */
  async hearsForRole(live: LiveSessionFace, productId: string, job: RoleJob): Promise<boolean> {
    if ((await sessionWarmth(live.id)).contextTokens < ROLE_WARM_CONTEXT) return true;
    if (job !== "product_manager") return false;
    const deck = await currentDeckForProduct(productId);
    return !!deck && deck.heldAt === null && deck.presentingSessionId === live.id;
  }

  /** Whether a session of `job` is already live for `owner` — `findLiveRoleSession` without the handle. */
  async liveRoleSession(owner: WakeOwner, job: WakeJob): Promise<boolean> {
    return await this.findLiveRoleSession(owner, job) !== undefined;
  }

  /**
   * Whether the ops manager is live on this product (AFK-394) — whether the
   * Managers tab's Derive trust would be refused `already-live`, so the tab
   * can say so rather than offer a button that does nothing.
   */
  async opsManagerLive(productId: string): Promise<boolean> {
    return await this.liveRoleSession({ altitude: "product", id: productId }, "ops_manager");
  }

  /**
   * The Ops policy write parked on the user's card right now, if any
   * (AFK-441): a pending recommendation exists nowhere but on the live ops
   * manager's permission slot, so the Managers tab reads it there and links
   * to the session where it is answered.
   */
  async pendingOpsPolicyCard(productId: string): Promise<{ sessionId: string; input: Record<string, unknown> } | null> {
    const live = await this.findLiveRoleSession({ altitude: "product", id: productId }, "ops_manager");
    const pending = live?.pendingPermission;
    return live && pending?.toolName === OPS_POLICY_TOOL ? { sessionId: live.id, input: pending.input } : null;
  }

  /**
   * The product manager live on a product (AFK-521), if one is: the session a
   * sitting's inputs reach and whose transcript the stage shows. `sitting.ts`
   * delivers to it, or wakes one through `wakeRole` where none is.
   */
  async liveProductManager(productId: string): Promise<LiveSessionFace | undefined> {
    return await this.findLiveRoleSession({ altitude: "product", id: productId }, "product_manager");
  }

  /** The live ops manager on this product, if one is — where answered amendments go as a message (AFK-526). */
  async liveOpsManager(productId: string): Promise<LiveSessionFace | undefined> {
    return await this.findLiveRoleSession({ altitude: "product", id: productId }, "ops_manager");
  }

  /** A product's live session of a role, where one is (AFK-1004: the Security lead, told its amendments' answers). */
  async liveRoleOf(productId: string, job: RoleJob): Promise<LiveSessionFace | undefined> {
    return await this.findLiveRoleSession({ altitude: "product", id: productId }, job);
  }
}

/** The live role sessions of this process, read off the one live map. */
export const liveRoles = new LiveRoles();
