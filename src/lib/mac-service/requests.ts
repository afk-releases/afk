/**
 * The tables the hub reads a Mac's join and its certificate renewal through
 * (AFK-2549), each with a reader for every key its declared type holds
 * (`satisfies Fields<T>`, AFK-2014). Here rather than in their routes, which
 * may export only handlers.
 */

import { certificateRequestOf } from "../cells/certificates";
import type { MacCertificateRequest, MacJoin } from "./types";
import type { Fields } from "../wire-read";

/**
 * A join. A certificate request that isn't one reads as `null`, so its route
 * refuses it rather than taking it for a join without one, which off a hub
 * `setup-mac.sh` sends.
 */
export const MAC_JOIN = {
  code: (v) => (typeof v === "string" && v && v.length <= 4096 ? v : undefined),
  csr: (v) => (v === undefined ? undefined : (certificateRequestOf(v) ?? null)),
} satisfies Fields<MacJoin>;

export const MAC_RENEWAL = { csr: certificateRequestOf } satisfies Fields<MacCertificateRequest>;
