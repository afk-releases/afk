/**
 * The store's driver and the statement sources it counts, in the model
 * (AFK-8887): the store's modules take them through `store/driver-types.ts`
 * and `store/dispatch.ts`, and `history/grants.ts`, a leaf the store loads,
 * from here.
 */

/** Who a statement is for: a person's request, the line's calls, or the server's own work outside any request. */
export type Source = "person" | "line" | "server";

/** One source's statements, as `bySource` counts them. */
export interface SourceCount {
  sent: number;
  waited: number;
  waitMs: number;
  /** Connection-ms: each connection's time from leaving idle to being idle again, a transaction's whole life included. */
  heldMs: number;
}

/**
 * The store's driver as its modules see it, declared below `driver.ts`,
 * which loads the schema copy that takes it (AFK-5216).
 */
export interface Driver {
  /** The channel this store's writes NOTIFY on. */
  channel: string;
  /** How many connections its pool holds: what the store counts its statements in flight against (`in-flight.ts`, AFK-2213). */
  pool: number;
  query(text: string, params: unknown[]): Promise<Result>;
  /** Run a script of statements with no parameters (DDL, migrations). */
  exec(script: string): Promise<void>;
  /** The JSON plan of a statement, its parameters left generic. */
  explain(text: string): Promise<unknown>;
  /**
   * Run `fn` in a transaction on one connection. Called inside another
   * transaction's driver, it is a savepoint.
   */
  begin<T>(fn: (tx: Driver) => Promise<T>): Promise<T>;
  /**
   * Call `onNotify` with its payload for every NOTIFY on `channel`, from any
   * connection, and `onListen` each time it listens, a reconnect's included,
   * where the driver can say so.
   */
  listen(channel: string, onNotify: (payload: string) => void, onListen?: () => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
  /** When the pool was last seen answering, on `Date.now()`'s clock (`Dispatch.answeredAt`, AFK-6139); absent where no dispatcher hands statements out. */
  answeredAt?(): number;
  /** Each source's statements since the pool opened (`Dispatch.bySource`, AFK-4277); absent where no dispatcher hands statements out. */
  bySource?(): Record<Source, SourceCount>;
  /**
   * The driver marks a statement's wait for a connection on its request's
   * note itself, from queueing to hand-out (AFK-4277), so `in-flight.ts`
   * infers none.
   */
  marksWait?: boolean;
}

export interface Result {
  rows: Record<string, unknown>[];
  /** Rows an INSERT, UPDATE or DELETE touched. */
  count: number;
}
