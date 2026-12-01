/**
 * A cell's one-time join token (AFK-811), minted where the hub runs: what the
 * Cells card's *Add a cell…* gives a person, for an operator installing a
 * cell from a terminal (deploy/cell/install.sh). Bundled into the hub's image
 * as seed/cell-join-token.mjs and run with `kubectl exec` in afk's server pod,
 * where its key is. Prints the token and nothing else.
 *
 *   node seed/cell-join-token.mjs [wildcard domain]
 *
 * A domain, where given (AFK-7716, the cell directory's CELL_WILDCARD_DOMAIN),
 * is stored on the new cell's record in the hub's store, as Add a cell's
 * Wildcard domain field stores it, so a hub chart entry naming that domain
 * alone hands the cell its wildcard. Refused, with no token minted, where it
 * isn't a domain or a joined cell already holds it.
 */
import { mintJoinToken } from "../src/lib/cells/tokens";
import { mintJoinTokenNaming } from "../src/lib/cells/wildcard-domain";

const minted = await mintJoinTokenNaming(
  async () => (await import("../src/lib/store")).openStore(process.env.HARNESS_DB ?? "pglite:"),
  process.argv[2],
  mintJoinToken,
);
if ("refused" in minted) {
  console.error(`cell-join-token: ${minted.refused}`);
  process.exit(minted.code);
}
console.log(minted.token);
// On Postgres the store's pool would keep the process alive.
process.exit(0);
