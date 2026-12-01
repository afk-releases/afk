import { makeA11yChecks } from "../a11y-checks";
import { connection } from "./connection";

/** `makeA11yChecks` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const a11yChecksArea = makeA11yChecks(connection.db);

export const {
  recordA11yCheck,
  a11yCheckOf,
  latestA11yChecks,
  claimA11yCheck,
  unclaimA11yCheck,
  a11yThingsOf,
  pruneA11yChecks,
} = a11yChecksArea;
