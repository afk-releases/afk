import type { GatewayRejected, GatewayServed } from "./types";

/**
 * What the hub sent a cell's gateway and what it applied, declared below
 * `gateway-applied.ts` so the kill switch's reach takes the types without
 * reaching above itself (AFK-5216).
 */

export interface Sent {
  digest: string;
  builtAt: number;
  /** The last poll that sent them (AFK-2972): unchanged orders sent after a dispatch carry it, whenever first built. */
  sentAt: number;
  stopped: boolean;
  /** Each product's jobs with a variant of their own, whose sessions meet that one rather than the product's. */
  variants: Record<string, string[]>;
}

export interface Applied {
  /** The digest of the orders the agent last applied; null where its agent reports none. */
  digest: string | null;
  /** Its last apply's error, where the last one failed. */
  error: string | null;
  /**
   * Where it reports an error, the first of those reports in a row (AFK-5918):
   * an agent whose credentials' sync is refused stands on its newest orders
   * and reports why at every poll, so this is how long that has lasted.
   */
  errorSince: number | null;
  /**
   * Beside a credentials' apply refused, how many credentials its routes need
   * that it doesn't hold (AFK-8614): null where its agent doesn't say, as one
   * from before it doesn't, and beside any other error.
   */
  credentialsShort: number | null;
  at: number;
  /**
   * Whether the agent says what it applied at all: one from before AFK-1710
   * (afk-cell 0.1.67) sends no `applied`, and says nothing to judge by.
   */
  reports: boolean;
  /**
   * Where it says it has applied nothing since it started (`applied: null`),
   * the first of those reports in a row. A healthy agent applies the hello's
   * orders before it first polls, so a null at a poll means that apply
   * failed, and it is behind from then, not from orders built before it.
   */
  nullSince: number | null;
  /**
   * The newest orders every Ready replica serves (AFK-2972): null while its
   * agent can't tell, undefined where its agent doesn't say.
   */
  served?: GatewayServed | null;
  /**
   * Where its agent says it can't tell what every replica serves
   * (`served: null`), the first of those reports in a row: behind from then.
   */
  servedNullSince?: number | null;
  /**
   * The listeners Envoy rejected on its Ready replicas (AFK-10349), empty
   * where its agent says none or doesn't say: a replica serves the newest
   * generation without them, so the gateway is behind all the same.
   */
  rejected: GatewayRejected[];
  /** Where it reports a rejection, the first of those reports in a row: behind from then. */
  rejectedSince: number | null;
}

/** A cell's record: the orders kept, oldest first, and what its agent last reported. */
export interface CellGateway {
  sent: Sent[];
  applied: Applied | null;
}
