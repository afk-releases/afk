/**
 * The tables the hub reads a cell's join, its certificate renewal and its
 * OpenBao asks through (AFK-2549), each with a reader for every key its
 * declared type holds (`satisfies Fields<T>`, AFK-2014). Here rather than in
 * their routes, which may export only handlers, so `cell-agent/wire.test.ts`
 * sends the agent's own bodies through them.
 */

import { certificateRequestOf } from "./certificates";
import { isEnvironmentName, isProductSlug } from "./names";
import type { CellCertificateRequest, CellJoin, CellOpenBaoJwtAsk } from "./types";
import type { Fields } from "../wire-read";

const token = (v: unknown) => (typeof v === "string" && v && v.length <= 4096 ? v : undefined);

/** A join: the name is the chart's display name, any text ("Fixture cell · UK South"), and absent reads as none. */
export const CELL_JOIN = {
  token,
  csr: certificateRequestOf,
  name: (v) => (typeof v === "string" ? v.slice(0, 200) : ""),
} satisfies Fields<CellJoin>;

export const CELL_RENEWAL = { csr: certificateRequestOf } satisfies Fields<CellCertificateRequest>;

const PURPOSES: CellOpenBaoJwtAsk["purpose"][] = ["eso", "delivery", "gateway"];

/**
 * An OpenBao ask. A product or an environment outside `names.ts`'s grammar
 * reads as `null`, so its route refuses it rather than taking it for an ask
 * that names none, as an agent from before AFK-2529 sends.
 */
export const OPENBAO_ASK = {
  clientId: (v) => (typeof v === "string" && v && v.length <= 200 ? v : undefined),
  purpose: (v) => PURPOSES.find((p) => p === v),
  product: (v) => (v === undefined ? undefined : isProductSlug(v) ? v : null),
  environment: (v) => (v === undefined ? undefined : isEnvironmentName(v) ? v : null),
} satisfies Fields<CellOpenBaoJwtAsk>;
