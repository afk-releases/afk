import { aside } from "./aside";
import { prepareQuietly, type PgDb } from "./connection";

/**
 * What more than one afk server on one board agree through the store
 * (AFK-1066): which of them leads, and which session holds a todo's Do.
 *
 * **The lease.** A hub runs two replicas, a leader and a standby. One row of
 * `server_leases` names the leader and when its hold runs out, both on the
 * database's clock, so two pods' clocks never disagree about it. The leader
 * renews it well inside its length; the standby takes it once it has run out,
 * or at once when the leader gives it up on its way down.
 *
 * **A pod's presence** (AFK-4064). Each hub server, leader or standby, keeps
 * a row `pod:<its pod's name>` of its own, renewed while it runs, so the
 * leader can read its standby's log by name without listing pods.
 *
 * **A warm standby, and the lease handed to it** (AFK-8527). A standby that
 * has warmed keeps a row `standby:<its holder>` naming its pod's address,
 * renewed at each of its reads of the lease. A leader stopping points the
 * door at one, drains, and hands the lease straight to it (`handLease`),
 * with a short hold the standby renews as its own, so no other server takes
 * it between. Beside the hand it leaves the standby one line,
 * `handover:<its holder>`, which the standby reads once as it leads.
 *
 * **The Do claim.** One row of `do_claims` per todo names the session that
 * holds its Do. A start or a revive claims it first and is refused while
 * another session holds it and is live: the floor beneath the in-process
 * guards (`startingTodos`, `doRefusal`), which see only their own server.
 *
 * **The lease's statements go aside** (`aside.ts`, AFK-6139): taking or
 * renewing it, giving it up and a pod's presence go down a connection of
 * their own, never queued behind the pool's, which a takeover's and the
 * live sessions' statements can fill for longer than a hold. A leader holds
 * the lease only as long past the pool last answering (`poolAnsweredAt`),
 * so a pool that answers nothing still hands over.
 */
export function makeLeases(db: PgDb) {
  const take = db.prepare(`
    INSERT INTO server_leases (name, holder, expires_at, taken_at)
    VALUES (@name, @holder, statement_timestamp() + @ttlMs::integer * interval '1 millisecond', statement_timestamp())
    ON CONFLICT (name) DO UPDATE SET
      holder = excluded.holder,
      expires_at = excluded.expires_at,
      taken_at = CASE WHEN server_leases.holder = excluded.holder THEN server_leases.taken_at ELSE excluded.taken_at END
    WHERE server_leases.holder = excluded.holder OR server_leases.expires_at <= statement_timestamp()
    RETURNING holder
  `);
  const release = db.prepare(`UPDATE server_leases SET expires_at = statement_timestamp() WHERE name = ? AND holder = ?`);
  const read = db.prepare(`SELECT holder, expires_at, taken_at, expires_at > statement_timestamp() AS live FROM server_leases WHERE name = ?`);
  // Quiet: renewed every few seconds by every pod, read by no page (AFK-4064).
  const present = prepareQuietly(
    db,
    `
    INSERT INTO server_leases (name, holder, expires_at, taken_at)
    VALUES (@name, @holder, statement_timestamp() + @ttlMs::integer * interval '1 millisecond', statement_timestamp())
    ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
  `,
    { evicts: false },
  );
  const livePods = db.prepare(
    `SELECT substr(name, 5) AS pod, holder FROM server_leases WHERE name LIKE 'pod:%' AND expires_at > statement_timestamp() ORDER BY name`,
  );
  const forgetPods = prepareQuietly(
    db,
    `DELETE FROM server_leases WHERE (name LIKE 'pod:%' OR name LIKE 'standby:%' OR name LIKE 'handover:%') AND expires_at < statement_timestamp() - interval '1 day'`,
    { evicts: false },
  );
  // Quiet too: a standby's row, renewed every few seconds, read by no page (AFK-8527).
  const sitDown = prepareQuietly(db, `UPDATE server_leases SET expires_at = statement_timestamp() WHERE name = ?`, { evicts: false });
  const standbyOf = db.prepare(
    `SELECT substr(name, 9) AS holder, holder AS ip FROM server_leases WHERE name LIKE 'standby:%' AND name <> ? AND expires_at > statement_timestamp() ORDER BY expires_at DESC, name LIMIT 1`,
  );
  const hand = db.prepare(`
    UPDATE server_leases SET holder = @to, expires_at = statement_timestamp() + @ttlMs::integer * interval '1 millisecond', taken_at = statement_timestamp()
    WHERE name = @name AND holder = @from AND expires_at > statement_timestamp()
    RETURNING holder
  `);
  const takeLine = db.prepare(`DELETE FROM server_leases WHERE name = ? AND expires_at > statement_timestamp() RETURNING holder`);
  const claimOf = db.prepare(`SELECT session_id FROM do_claims WHERE todo_id = ?`);
  const liveSession = db.prepare(`SELECT 1 FROM sessions WHERE id = ? AND status NOT IN ('ended', 'error')`);
  // The claim in one statement (AFK-5394), so a Start waits on no other
  // transaction's turn. A conflict takes the row's lock, and Postgres checks
  // the WHERE against the newest claim, but the subquery reads the sessions
  // as the statement's snapshot had them. So the holder must be seen ended:
  // one made after the snapshot, which another start can just have claimed
  // for, is unseen and refuses, as a holder seen live does. A holder with no
  // row at all refuses too: `session_id` has no foreign key, but no code
  // deletes a session row, so an unseen holder is one made since.
  const putClaim = db.prepare(`
    INSERT INTO do_claims (todo_id, session_id, claimed_at) VALUES (@todo, @session, statement_timestamp())
    ON CONFLICT (todo_id) DO UPDATE SET session_id = excluded.session_id, claimed_at = excluded.claimed_at
    WHERE do_claims.session_id = excluded.session_id
       OR EXISTS (SELECT 1 FROM sessions s WHERE s.id = do_claims.session_id AND s.status IN ('ended', 'error'))
    RETURNING session_id
  `);

  /**
   * Claim `todoId`'s Do for `sessionId`: null when it now holds it, or the
   * id of the session that does. One statement and no transaction
   * (AFK-5394): two servers claiming one todo at once meet on the claim's
   * row, and the second is refused unless it sees the first's session ended.
   */
  async function claimDo(todoId: string, sessionId: string): Promise<string | null> {
    if (await putClaim.get({ todo: todoId, session: sessionId })) return null;
    // Refused, so a claim stood a moment ago; one gone since is claimed afresh.
    const held = (await claimOf.get(todoId)) as { session_id: string } | undefined;
    return held ? held.session_id : await claimDo(todoId, sessionId);
  }

  return {
    /**
     * Take or renew the lease `name` for `holder`, for `ttlMs` from now:
     * true when `holder` holds it, false while another's hold still runs.
     */
    async takeLease(name: string, holder: string, ttlMs: number): Promise<boolean> {
      return !!(await aside(() => take.get({ name, holder, ttlMs: Math.round(ttlMs) })));
    },

    /** Give the lease up at once, if `holder` holds it, so a standby needn't wait out its length. */
    async releaseLease(name: string, holder: string): Promise<void> {
      await aside(() => release.run(name, holder));
    },

    /** Say this server's pod is up, for `ttlMs` from now, whoever said so before. */
    async notePod(pod: string, holder: string, ttlMs: number): Promise<void> {
      await aside(() => present.run({ name: `pod:${pod}`, holder, ttlMs: Math.round(ttlMs) }));
    },

    /** Say this server stands by warm at `ip`, for `ttlMs` from now (AFK-8527). */
    async standBy(holder: string, ip: string, ttlMs: number): Promise<void> {
      await aside(() => present.run({ name: `standby:${holder}`, holder: ip, ttlMs: Math.round(ttlMs) }));
    },

    /** This server no longer stands by: it leads, or it is stopping. */
    async sitDown(holder: string): Promise<void> {
      await aside(() => sitDown.run(`standby:${holder}`));
    },

    /** The warm standby noted most lately, other than `except`, with its pod's address; null where none is. */
    async warmStandby(except: string): Promise<{ holder: string; ip: string } | null> {
      return ((await aside(() => standbyOf.get(`standby:${except}`))) as { holder: string; ip: string } | undefined) ?? null;
    },

    /**
     * Hand the lease `name` from `from` to `to`, held for `ttlMs` from now, and
     * leave `to` one line beside it: true where `from` still held it and it
     * went. `to` renews it as its own at its next read of the lease.
     */
    async handLease(name: string, from: string, to: string, ttlMs: number, line: string): Promise<boolean> {
      const handed = !!(await aside(() => hand.get({ name, from, to, ttlMs: Math.round(ttlMs) })));
      if (handed) await aside(() => present.run({ name: `handover:${to}`, holder: line, ttlMs: 60_000 }));
      return handed;
    },

    /** The line a leader that handed `holder` the lease left it, taken once; null where none waits. */
    async handoverLine(holder: string): Promise<string | null> {
      return ((await aside(() => takeLine.get(`handover:${holder}`))) as { holder: string } | undefined)?.holder ?? null;
    },

    /** The pods whose servers said so within their hold, by name; a day's dead ones are forgotten on the way. */
    async livePods(): Promise<{ pod: string; holder: string }[]> {
      await forgetPods.run();
      return (await livePods.all()) as { pod: string; holder: string }[];
    },

    /** When the store's pool was last seen answering (`Driver.answeredAt`): now where nothing waits for a connection, or no dispatcher hands them out. */
    async poolAnsweredAt(): Promise<number> {
      return (await db.driver).answeredAt?.() ?? Date.now();
    },

    /** Who holds the lease `name`, and whether that hold still runs; null when nobody ever took it. */
    async leaseOf(name: string): Promise<{ holder: string; expiresAt: string; takenAt: string; live: boolean } | null> {
      const r = (await read.get(name)) as { holder: string; expires_at: string; taken_at: string; live: boolean } | undefined;
      return r ? { holder: r.holder, expiresAt: r.expires_at, takenAt: r.taken_at, live: !!r.live } : null;
    },

    /**
     * Who holds `todoId`'s Do in the store, live, if not `sessionId`: what
     * `claimDo` would refuse it for, read without claiming (AFK-1649), so a
     * message is never saved for a Do another server's Do has taken over.
     */
    async doClaimHolder(todoId: string, sessionId: string): Promise<string | null> {
      const held = (await claimOf.get(todoId)) as { session_id: string } | undefined;
      return held && held.session_id !== sessionId && (await liveSession.get(held.session_id)) ? held.session_id : null;
    },

    claimDo,
  };
}

export type Leases = ReturnType<typeof makeLeases>;
