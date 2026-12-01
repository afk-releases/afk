/** What `untilBlocked` asks through: a transaction, a driver, any connection's `query`. */
export interface LockWatch {
  query(text: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * Until some backend waits on a lock that the backend `holder` holds, as
 * `pg_blocking_pids` reads it on a real Postgres (AFK-9387). `waiter` is the
 * write expected to wait: should it settle first, it never waited, and this
 * throws. Nothing else bounds the poll but the test's own timeout, since under
 * a whole `src/lib/store` run the write can take seconds to reach the server
 * (AFK-9231's Verify saw a 4 s poll end first). Only a wait on `holder` counts,
 * so another file's lock wait never passes for this one.
 */
export async function untilBlocked(watch: LockWatch, holder: number, waiter: Promise<unknown>): Promise<void> {
  let settled = false;
  const done = () => (settled = true);
  waiter.then(done, done);
  for (;;) {
    const { rows } = await watch.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [holder]);
    if (Number(rows[0].n) > 0) return;
    if (settled) throw new Error(`the write settled without waiting on a lock held by backend ${holder}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The backend a connection, such as a transaction, runs on. */
export async function backendPid(watch: LockWatch): Promise<number> {
  const { rows } = await watch.query("SELECT pg_backend_pid() AS pid", []);
  return Number(rows[0].pid);
}
