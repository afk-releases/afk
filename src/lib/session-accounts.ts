import type { TurnFault } from "./api-retry";
import type { Account } from "./domain/clients";
import { isLiveStatus } from "./domain/sessions";
import { BY_PLATFORM } from "./domain/todos";
import { watchedHolders } from "./held-answers";
import { onHub } from "./hub";
import { lockLine, lockOf, unreadLine, unreadOf } from "./kiro-cloud-config";
import { markHolds } from "./limit-marks";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { type PoolWorld, readPools } from "./pool-read";
import { notifyProviderStop } from "./push";
import { type ReachResult, type ReachRun, reachRun } from "./reach-run";
import { providerStopNow } from "./provider-stop";
import { isScopeUnread, pickForSession, sessionLevel, unlessScopeUnread } from "./session-pick";
import { pinOfSession } from "./todo-account";
import { WOKEN_TEXT_LIMIT } from "./session-turn-ends";
import { accountOfSessionRecord, clearCredentialUnreadable, clearProviderStop, clearTokenRefused, clearUsageLimit, getAccount, markProviderStop, markTokenRefused, markUsageLimit } from "./store/bound/accounts";
import { saveDoMessage } from "./store/bound/do-messages";
import { latestReading } from "./store/bound/limit-readings";
import { getProduct, getTodo, setTodoRest } from "./store/bound/products";
import { clearSessionLimited, getSession, listLimitedSessions, markSessionLimited, sessionSpawnAccount } from "./store/bound/sessions";
import { LIMITED_EVENT, limitReset, limitRestLine, PICK_MOVED_EVENT, type RateLimitSeen } from "./usage-limit";
import { heldWordsMessage, pickMovedMessage } from "./wakes";


/**
 * How long a Kiro seat is held before a start reads its cloud config again,
 * where its organization locks afk's briefing (AFK-7095) or afk couldn't see
 * whether it does (AFK-10730). It protects the seat's credits and the pick's
 * starts from a loop of sessions that each stop at once. Every cause waits on
 * someone outside afk (an org admin's unlock, a key, Kiro answering again,
 * the egress list, a cache format afk reads), so an hour costs a seat still
 * stopped one start an hour, and one that recovered sooner at most an hour.
 */
export const CLOUD_LOCK_HOLD_MS = 60 * 60_000;
/**
 * The accounts sessions run on (AFK-428, AFK-1230, AFK-2657), moved out of
 * `session-manager.ts` by AFK-5224 (SM7 of AFK-5132's plan): taking a live
 * session off an account its client has moved from, the moves a hub's
 * per-client slot makes, the usage window a session waits on, and each
 * live session's own account. Above
 * `reach-run.ts` and `held-answers.ts`, and below `session-revives.ts`,
 * which imports it.
 */

export class SessionAccounts {
  /** Sessions `wakeAfterLimit` is moving onto their client's account now (AFK-2657): their stop settles nothing held with them. */
  readonly moving = new Set<string>();

  private get live(): Map<string, LiveSessionFace> {
    return liveSessions.live;
  }
  private reach(...args: Parameters<ReachRun["reach"]>): Promise<ReachResult> {
    return reachRun.reach(...args);
  }

  /**
   * Take the process of a live, idle session spawned on another account
   * than its client's now (AFK-2657), so the reach after revives it there.
   * Marked `moving` first, and unwatched, so the stop forwards nothing held
   * with it. True where nothing is left running on the old account — it was
   * never live, already on the new one, or taken; false where it is mid-turn
   * (it meets the limit and is marked again) or would not go.
   */
  async offOldAccount(sessionId: string): Promise<boolean> {
    const live = this.live.get(sessionId);
    if (!live || !isLiveStatus(live.status)) return true;
    const running = live.runningAccountId;
    // The pick for its next spawn (AFK-2754): with the whole pool held there is nowhere to take it, so it stays,
    // as it does where its scope can't be read (AFK-13269).
    const next = (await unlessScopeUnread(pickForSession(sessionId, { holder: false, room: {} })))?.account;
    if (!next) return false;
    if (!running || running === next.id) return true;
    if (live.status !== "idle") return false;
    this.moving.add(sessionId);
    const watcher = watchedHolders.get(live);
    if (watcher) {
      live.emitter.off("event", watcher);
      watchedHolders.delete(live);
    }
    live.endAfterTurn();
    if (await live.takeProcess("account")) return true;
    this.moving.delete(sessionId);
    return false;
  }

  /**
   * On a hub, while a client's gateway holds one Claude slot for it
   * (AFK-2754's per-client rule, until its cell's agent routes by account,
   * AFK-2758): every live session still on an
   * account its client's pick has moved off is taken from it and revived on
   * the new one, as `offOldAccount` takes one. An idle one goes at once; a
   * busy one is left to finish its turn and is taken at the first tick that
   * finds it idle. A session a usage window marked is the window's
   * (`wakeAfterLimit`), and one whose whole pool is held stays where it is.
   */
  async moveOffOldPicks(pools: PoolWorld): Promise<string[]> {
    if (!onHub()) return [];
    const moved: string[] = [];
    const marked = new Set((await listLimitedSessions()).map((s) => s.id));
    for (const live of [...this.live.values()]) {
      if (!isLiveStatus(live.status) || live.status !== "idle" || marked.has(live.id) || this.moving.has(live.id)) continue;
      const running = live.runningAccountId;
      if (!running) continue;
      // A Do pinned to an account (AFK-7264) never follows its client's pick.
      if (await pinOfSession(live.id).catch(() => null)) continue;
      // One whose scope can't be read stays where it is, and the rest still move (AFK-13269).
      const level = await unlessScopeUnread(sessionLevel(live.id));
      if (!level) continue;
      const client = pools.clientOf(level);
      if (!client || !pools.perClient(client)) continue;
      const pick = pools.pickAt({ kind: "client", id: client }).account;
      if (!pick || pick.id === running) continue;
      const from = pools.accounts.get(running)?.name ?? "its old account";
      const record = await getSession(live.id);
      if (!record || !(await this.offOldAccount(live.id))) continue;
      try {
        const said = { message: pickMovedMessage(from, pick.name), event: { type: PICK_MOVED_EVENT, payload: { from, to: pick.name } } };
        const reached = await this.reach({ session: record }, async () => [said], { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "resumable" });
        if (!("gone" in reached)) moved.push(live.id);
      } catch (e) {
        log.error("session-manager", `could not move ${live.id} onto ${pick.name}`, e);
      } finally {
        this.moving.delete(live.id);
      }
    }
    return moved;
  }

  /**
   * The rest line of the usage window `sessionId` waits on (AFK-1962), while
   * its mark stands ahead (`markSessionLimited`) and still holds it: marked
   * on the account it runs on now, or on another while that one is at a
   * limit too (AFK-2657, `markHolds`). Null where it waits on none. One
   * being moved to its new account still reads as waiting, so its stop
   * forwards nothing, and so does one whose pool has room elsewhere while
   * its live process still runs on the marked account (AFK-7497): it waits
   * for the ready sweep's `wakeAfterLimit` to move it, and has not had its
   * look. Once it runs on another account, or has ended, it waits on none.
   */
  async windowHolding(sessionId: string, now = Date.now()): Promise<string | null> {
    const mark = (await listLimitedSessions()).find((s) => s.id === sessionId && Date.parse(s.limitedUntil) > now);
    if (!mark) return null;
    if (!this.moving.has(sessionId) && !this.awaitsMove(sessionId, mark.limitedAccountId) && !(await markHolds(mark, await readPools(now), now)).holds) return null;
    const account = await getAccount(mark.limitedAccountId);
    return limitRestLine(account?.name ?? "its account", mark.limitedUntil, now, account?.provider === "kiro");
  }

  /** Live and still on the account its mark names (AFK-7497): the sweep has yet to move it. */
  private awaitsMove(sessionId: string, markedAccountId: string): boolean {
    const live = this.live.get(sessionId);
    return !!live && isLiveStatus(live.status) && live.runningAccountId === markedAccountId;
  }

}

export const sessionAccounts = new SessionAccounts();

/**
 * One live session's account (AFK-428, AFK-1053, AFK-1230): the one it was
 * spawned on and the one its readings are stamped with, the wait for one its
 * owner may use, and what a turn's end says about it. Composed by each
 * `LiveSession` as `accounts` (AFK-5224), reaching the session's core
 * through `LiveSessionFace`.
 */
export class SessionAccount {
  constructor(private readonly session: LiveSessionFace) {}

  /** The client this session's work is under, read once for its readings' slot on a hub. */
  private clientIdForSlot: Promise<string | null> | null = null;

  /** The latest `rate_limit_event` this process reported (AFK-1230): what a turn ending on the limit reads its reset from. */
  rateLimitSeen: RateLimitSeen | null = null;


  /**
   * The id a reading or a ledger row is stamped with (AFK-429): the
   * account this process was spawned on. On a hub, while a client's
   * gateway holds one Claude slot for it (AFK-2754's per-client rule, until
   * its cell's agent routes by account, AFK-2758), the account that slot's secret was written from
   * (`Written.account`, AFK-1571), since that is the account its calls go
   * out on: one account's readings never land on another, and a paid
   * account's spend reaches its own budgets. Nothing is reported before
   * the spawn, so the fallback to the spawn's record is only there for the
   * type.
   */
  async accountId(): Promise<string> {
    const spawned = (this.session.account ?? (await this.spawnedAccount())).id;
    if (!onHub()) return spawned;
    const client = await (this.clientIdForSlot ??= sessionLevel(this.session.id).then(
      async (level) => (level.kind === "all" ? null : level.kind === "client" ? level.id : ((await getProduct(level.id))?.clientId ?? null)),
      // A scope that can't be read stamps the spawned account, and the next reading reads it again (AFK-13269).
      (e: unknown) => {
        if (!isScopeUnread(e)) throw e;
        this.clientIdForSlot = null;
        return null;
      },
    ));
    if (!client) return spawned;
    const { perClientSlotAccount } = await import("./gateway/slots");
    return (await perClientSlotAccount(client).catch(() => null)) ?? spawned;
  }

  /**
   * The account an adopted runner's process was spawned on (AFK-1133), as
   * its spawn stored it, never its client's account now: a client moved
   * since keeps this process where it started, through the restart too, and
   * the move reaches it at its next revive. A replaced credential keeps the
   * row, so the process stays on it. A row from before the store kept the
   * id, or one no account answers (nothing deletes an account, and the
   * ledger's and readings' stamps reference one), resolves afresh, as
   * adoption always did.
   */
  async spawnedAccount(): Promise<Account> {
    const id = await sessionSpawnAccount(this.session.id);
    return (id ? await getAccount(id) : null) ?? (await accountOfSessionRecord(this.session.id));
  }

  /**
   * `start` failing before the process is up: said on the transcript, the
   * status, and — after both, so anything watching the status has seen it
   * first — `startOutcome`, which is what puts back what this start used up
   * (AFK-548).
   */
  /**
   * Wait for an account its owner may use (AFK-1053). A Do rests on its
   * todo, due now, with the reason as its line: the ready sweep holds it and
   * revives it once its client's account serves its owner. A Do that has
   * never run (no resume handle) and every other session can't rest, so its
   * start fails with the reason, and a sweep's start goes back in the Ready
   * queue. `spawning` is a refused spawn; otherwise it's a running session
   * that ends with its turn.
   */
  async waitForAccount(why: string, spawning: boolean, backAt: string | null = null): Promise<void> {
    await this.session.record("account_held", { why });
    const row = await getSession(this.session.id);
    const resting = row?.altitude === "todo" && row.mode === "do" && Boolean(row.cliSessionId);
    if (resting) {
      await setTodoRest(BY_PLATFORM, row!.attachId, { at: backAt ?? new Date().toISOString(), why, for: "blocked" });
    }
    // A person's words to a start that never spawns are saved for the
    // revive (AFK-4513), told once after what it is owed, as a peer's are
    // (AFK-1649); the transcript already shows them said.
    if (spawning && resting) {
      const ref = (await getTodo(row!.attachId))?.ref ?? "its todo";
      for (const w of this.session.typedBeforeSpawn.splice(0)) {
        await saveDoMessage(row!.attachId, w.speaker ?? "a person", heldWordsMessage(ref, w.speaker, why, w.text, w.files), {
          type: "held_words_told",
          payload: { todo: ref, ...(w.speaker ? { from: w.speaker } : {}), text: w.text.slice(0, WOKEN_TEXT_LIMIT) },
        });
      }
    }
    if (!spawning) {
      this.session.endAfterTurn();
      return;
    }
    if (!resting) {
      await this.session.failStart(new Error(why));
      return;
    }
    await this.session.setStatus("ended");
    this.session.settleStart({ up: false, ended: true, held: true });
  }

  /**
   * What this turn says about the account (AFK-428), as `turnFault` read it.
   * A refused credential stamps the account: a revoked or expired token
   * stops every client on the account at once, so the ready sweep holds
   * their work and the Inbox lists the account once, with its push, where
   * a row of idle sessions would not (AFK-1983). The session also says it in its own transcript, so
   * it does not read as having merely gone quiet. A turn that succeeds clears
   * the stamps, so a refusal that turned out to be temporary does not leave a
   * stale warning. A cell's gateway refusing the call itself stamps nothing:
   * the credential was never sent (AFK-1888).
   */
  async noteAccountAuth(fault: TurnFault) {
    const account = this.session.account;
    if (fault.line) await this.session.record("error", { message: fault.line });
    if (fault.parks === "refused") this.session.tokenRefused = true;
    if (!account) return;
    // Nobody has seen what Kiro sends when a seat's credits run out, so a
    // failed turn on one reads the seat's credits there and then (AFK-6742):
    // at 100% it ended on a used-up window, as a Claude turn's rate_limit does.
    if (account.provider === "kiro" && fault.stamp === null) {
      await this.noteKiroFailure(account);
      return;
    }
    switch (fault.stamp) {
      case "token_refused":
        // The Inbox lists it and pushes once (AFK-1983), and the sweep holds its work.
        await markTokenRefused(account.id);
        return;
      case "money":
        // Holds its clients' work as a spent budget does, and pushes once.
        await this.noteMoneyStop(account, fault.refusal!);
        return;
      case "usage_limit":
        await this.noteUsageLimit(account, true);
        return;
      case "clear":
        await clearTokenRefused(account.id);
        await clearCredentialUnreadable(account.id);
        await clearProviderStop(account.id);
        // A turn that ran says the window has room again, whatever the stamp said.
        await clearUsageLimit(account.id);
        await clearSessionLimited(this.session.id);
        return;
    }
  }

  /**
   * Stamp the account stopped on money and push once. A stamp whose named
   * time has passed is stamped over, compare-and-set on its `at` (AFK-11829).
   */
  private async noteMoneyStop(account: Account, refusal: NonNullable<TurnFault["refusal"]>) {
    const stamped = (await getAccount(account.id))?.providerStop ?? null;
    const lapsed = stamped && !providerStopNow(stamped, Date.now()) ? stamped.at : null;
    if (await markProviderStop(account.id, refusal.message, lapsed)) void notifyProviderStop(account, refusal);
  }

  /**
   * A subscription's usage window, used up (AFK-1230): the account is
   * stamped until its reset and this session marked, so the Inbox lists the
   * account once and the session waits on the window rather than reading as
   * asking you. The reset is read off the account's own readings
   * (`limitReset`). The session says so in its transcript. `refused`: the
   * turn met the refusal itself, so a Kiro seat's month is out whatever its
   * reading says, a seat with no cap reading 0 (AFK-8299), and it waits
   * for the month's reset that reading names.
   */
  private async noteUsageLimit(account: Account, refused = false) {
    // A Kiro seat's one window is its month of credits (AFK-6742).
    const credits = account.provider === "kiro";
    const readings = credits
      ? [await latestReading("monthly_credits", account.id)]
      : await Promise.all([latestReading("five_hour", account.id), latestReading("seven_day", account.id)]);
    const read = credits && refused ? readings.map((r) => r && { ...r, utilization: 1 }) : readings;
    const until = limitReset(credits ? null : this.rateLimitSeen, read);
    const line = limitRestLine(account.name, until, Date.now(), credits);
    await markUsageLimit(account.id, until);
    await markSessionLimited(this.session.id, account.id, until);
    await this.session.record(LIMITED_EVENT, { accountId: account.id, account: account.name, until, line });
    this.session.usageLimited = { until, line };
  }

  /**
   * A session that ended on its Kiro seat's cloud config: where `error` is a
   * lock's (AFK-7095), or says afk couldn't see whether there is one
   * (AFK-10730), its account is held an hour with the line naming it, as a
   * used-up window is stamped, so the pick passes it over, the Inbox lists
   * it, and the next start after the hour reads the seat again. Returns what
   * the session says it ended on: the line, naming the account, in the
   * engine's place, or `error` as it was.
   */
  async noteCloudStop(error: string): Promise<string> {
    const locked = lockOf(error);
    const unread = locked ? null : unreadOf(error);
    if (!locked && !unread) return error;
    const account = this.session.account;
    const name = account?.name ?? null;
    const line = locked ? lockLine(name, locked) : unreadLine(name, unread!);
    if (account?.provider === "kiro") await markUsageLimit(account.id, new Date(Date.now() + CLOUD_LOCK_HOLD_MS).toISOString(), line);
    return line;
  }

  /**
   * A failed turn on a Kiro account (AFK-6742): the seat's credits read at
   * once from afk's server, and at 100% the turn ended on a used-up window.
   * A refused key is stamped as a refused credential is. A read that fails
   * changes nothing: the turn's failure stands as the session said it.
   */
  private async noteKiroFailure(account: Account) {
    try {
      const read = await (await import("./kiro-credits")).readKiroCredits(account);
      if (read.refused) await markTokenRefused(account.id);
      else if (read.usedUp) await this.noteUsageLimit(account);
    } catch (e) {
      log.error("session-manager", `${account.name}'s credits couldn't be read after a failed turn`, e instanceof Error ? e.message : e);
    }
  }

  /**
   * A Do whose turn ended on its account's usage window rests on its todo
   * until the reset (AFK-1230), `for: "blocked"`, and ends with the turn: the
   * ready sweep holds it while the account's stamp stands and revives it on
   * the first tick after, within the caps. True where it rested; anything
   * else waits live, on a verdict saying so.
   */
  async restOnUsageWindow(limited: { until: string; line: string }): Promise<boolean> {
    const row = await getSession(this.session.id);
    if (!(row?.altitude === "todo" && row.mode === "do" && row.cliSessionId)) return false;
    await setTodoRest(BY_PLATFORM, row.attachId, { at: limited.until, why: limited.line, for: "blocked" });
    this.session.endAfterTurn();
    return true;
  }

}
