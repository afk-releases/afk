/**
 * The hub's fixture board (AFK-810): the integration tier's own seed
 * (`seed-tier.mts`), run once, into an empty schema. The `afk-hub` chart runs
 * this as its server's init step, under the server's own `AFK_HOME` and
 * `HARNESS_DB`, so the fixture product's repo lands on the volume afk's git
 * remote serves from. A schema that already holds a board is kept, so a
 * restart or an upgrade never wipes it, unless seed-tier's mark says a seed
 * began there and never finished (AFK-4880, `hub-seed-keep.ts`). The
 * cutover (AFK-815) puts the real board in its place.
 *
 * It runs bundled (images/hub/Dockerfile), from the hub's image beside the
 * server, so the hub ships one image.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** A scripted account's credential path: there is none, and nothing reads it (AFK-1369). */
const SCRIPTED_TOKEN_PATH = "none:scripted";
/** The client the release proof's product is under, holding the keyed account (AFK-1368). */
const PROOF_CLIENT = "Release proof";

if (process.argv.includes("--seed")) {
  await import("./seed-tier.mts");
}

const db = process.env.HARNESS_DB;
if (!db || !/^postgres(ql)?:\/\//.test(db)) {
  console.error("hub-seed: HARNESS_DB must name the hub's fixture database on its afk-pg");
  process.exit(2);
}
// The store reads afk-pg's password from its file, and so do this check and
// the seed's own wipe, which connect directly: never PGPASSWORD, which the
// seed's child would inherit and `ps -E` shows (AFK-1343).
const pgPass = process.env.AFK_PG_PASSWORD_FILE
  ? { pass: readFileSync(process.env.AFK_PG_PASSWORD_FILE, "utf8").trim() }
  : {};
const schema = new URL(db).searchParams.get("search_path") ?? "public";
const { default: postgres } = await import("postgres");
// TLS as the store connects (AFK-1063): a hub's afk-pg refuses a plain
// connection, so the seed's own check and wipe verify against its CA too.
const { pgTls } = await import("../src/lib/store/driver.ts");
const ssl = pgTls();
const sql = postgres(db, { ...pgPass, ...(ssl ? { ssl } : {}), max: 1, onnotice: () => {} });
// Both replicas' pods run this as they start (AFK-1066): the first to take
// the lock seeds an empty schema, and the other waits, then finds it held.
await sql`select pg_advisory_lock(hashtext('afk-hub-seed'))`;
// Seeded only where empty or where a seed began and never finished (AFK-4880):
// any other board, the real one or a restored one, is left as it stands.
const { heldBoard, heldBoardLine } = await import("../src/lib/hub-seed-keep");
const held = await heldBoard((text, params) => sql.unsafe(text, params as never[]), schema);
console.log(heldBoardLine(held, schema));
if (held === "empty" || held === "unfinished") {
  // The seed exits when it is done, so it runs as a child of this, which
  // carries on after it (AFK-1210).
  execFileSync(process.execPath, [...process.execArgv, process.argv[1], "--seed"], { stdio: "inherit", env: process.env });
}

// A fixture board on a hub (AFK-1210): its fixture Claude account, the key
// the user puts as <slug>.token beside the others (put-claude-account.sh),
// or on EKS the hub chart's ExternalSecret writes there from Secrets Manager
// (AFK-2146, seed.secretsManager), read at $HOME/.afk/accounts/<slug>.token;
// and the model every session runs, a cheap one. Where the chart names a
// scripted account too (AFK-1369), that one is made and is the board's
// default, so a session runs afk's scripted CLI and costs nothing, and the
// keyed account serves only whoever is given it in Settings. Otherwise the
// keyed account is the default. The default (All clients' pool, AFK-2754)
// is put back at every start; the model is set only once.
const seedAccount = process.env.AFK_SEED_ACCOUNT?.trim();
const seedScripted = process.env.AFK_SEED_SCRIPTED_ACCOUNT?.trim();
const seedModel = process.env.AFK_SEED_MODEL?.trim();
const slug = (s: string | undefined): s is string => !!s && /^[a-z0-9][a-z0-9-]{0,39}$/.test(s);
if (seedAccount || seedScripted || seedModel) {
  const { openStore } = await import("../src/lib/store");
  const { isScriptedProvider } = await import("../src/lib/domain/clients");
  const store = openStore(db);
  const ensure = async (name: string, scripted: boolean) => {
    const have = (await store.listAccounts()).find((a) => a.name === name);
    if (have) return { account: have, made: false };
    const account = scripted
      ? await store.createAccount(name, SCRIPTED_TOKEN_PATH, { provider: "scripted" })
      : await store.createAccount(name, path.join(homedir(), ".afk", "accounts", `${name}.token`), { provider: "anthropic" });
    return { account, made: true };
  };
  const keyed = slug(seedAccount) ? await ensure(seedAccount, false) : null;
  const scripted = slug(seedScripted) ? await ensure(seedScripted, true) : null;
  if (scripted && !isScriptedProvider(scripted.account.provider)) {
    console.error(`hub-seed: Claude account ${seedScripted} is already on the board and is not scripted, so it is left as it is`);
  }
  const chosen = scripted && isScriptedProvider(scripted.account.provider) ? scripted : keyed;
  // All clients' pool is that one account (AFK-2754), put back at every start.
  const allPool = (await store.listPoolMembers()).filter((m) => m.level.kind === "all");
  if (chosen && !(allPool.length === 1 && allPool[0].accountId === chosen.account.id)) await store.setPool({ kind: "all" }, [{ accountId: chosen.account.id }]);
  if (keyed?.made) console.log(`hub-seed: Claude account ${seedAccount} made${chosen === keyed ? " the board's default" : ""}`);
  if (scripted?.made) console.log(`hub-seed: scripted Claude account ${seedScripted} made the board's default: sessions run the scripted CLI`);
  // The release proof's own client (AFK-1368, on the user's pick): the keyed
  // account is its client's, so only the proof's Dos call a model, and every
  // other fixture Do stays on the scripted default. Its product has no repos:
  // the proof's Do clones nothing. Made once, and its account set each boot.
  const proofSlug = process.env.AFK_RELEASE_PROOF?.trim();
  if (keyed && slug(proofSlug)) {
    const client = (await store.listClients()).find((c) => c.name === PROOF_CLIENT) ?? (await store.createClient(PROOF_CLIENT, "PRF"));
    // Its pool holds the keyed account (AFK-2754): put back where it doesn't, and left alone where a proof added another beside it.
    const ownPool = (await store.listPoolMembers()).filter((m) => m.level.kind === "client" && m.level.id === client.id);
    if (!ownPool.some((m) => m.accountId === keyed.account.id)) await store.setPool({ kind: "client", id: client.id }, [{ accountId: keyed.account.id }]);
    // A slim cell adopts every client only as it first joins, so a client made
    // after that goes to the cell the others are in; its agent reads its
    // clients from each poll's orders.
    const cellId = client.cellId ?? (await store.listClients()).find((c) => c.cellId)?.cellId ?? null;
    if (cellId && client.cellId !== cellId) await store.updateClient(client.id, { cellId });
    // The model its client's sessions run (AFK-5519, the chart's releaseProof.model), so a proof
    // on a capped key costs a cheap model's tokens whatever the board's default; set at every start.
    const proofModel = process.env.AFK_RELEASE_PROOF_MODEL?.trim();
    if (proofModel && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(proofModel)) {
      const { baseModelKey } = await import("../src/lib/model-dials");
      await store.setSetting(baseModelKey({ kind: "client", id: client.id }), proofModel);
    }
    const have = (await store.listProducts("active")).find((p) => p.slug === proofSlug);
    if (!have) {
      const made = await store.createProduct(PROOF_CLIENT, { clientId: client.id, ask: "This board's release proof (AFK-1368): a real Do on a fresh todo at each commit this board runs." });
      if (made.slug !== proofSlug) console.error(`hub-seed: the release proof's product is ${made.slug}, not ${proofSlug}: the chart's releaseProof.product names another`);
      else console.log(`hub-seed: client ${PROOF_CLIENT} runs on ${seedAccount}, with product ${made.slug} for the release proof`);
    } else if (have.clientId !== client.id) {
      console.error(`hub-seed: product ${proofSlug} is another client's, so the release proof's Do runs on that client's account`);
    }
  }
  // What afk's journeys explore, and their scripts, where this board's sessions are scripted
  // (AFK-6584): a round on staging drives this board as a pinned copy's replay drives a copy's.
  // Never on a keyed default, so a board whose sessions call a model never gains the product.
  if (chosen === scripted && scripted) {
    const { SCRIPTED_SCRIPTS } = await import("../src/lib/account-token");
    const { ensureJourneys } = await import("../e2e/journeys-seed");
    console.log(`hub-seed: ${await ensureJourneys(store, SCRIPTED_SCRIPTS)}`);
  }
  if (seedModel && (await store.setSetting("default_model", seedModel, { ifAbsent: true }))) {
    console.log(`hub-seed: every session runs ${seedModel} unless a level says otherwise`);
  }
}
// Fixture's probes in every form (AFK-4639), added once to its accepted Ops
// policy on a hub's fixture board, so the slim cell probes each form live
// and `list_deliveries` shows what each answered. Each reaches only this
// environment: its server's Service, its Postgres's, and its own host
// through the cell's Gateway, the one place here that answers HTTP/2; no
// gRPC server runs here, so that line reads the HTTP status it answers. A
// policy that already names a probe is left as it is.
const environmentHost = process.env.AFK_ENVIRONMENT_HOST?.trim();
if (environmentHost && /^[a-z0-9.-]+$/.test(environmentHost)) {
  const { openStore } = await import("../src/lib/store");
  const { addFixtureProbes } = await import("../src/lib/hub-seed-probes");
  console.log(`hub-seed: ${await addFixtureProbes(openStore(db), environmentHost)}`);
}
// A keyless Bedrock account at the id the chart names (AFK-2146,
// `seed.bedrock`), so its tokens' subject, `account:<id>`, is the one the
// AWS bootstrap's trust pins on every rebuild. Its file, the keyless mark
// alone, is under the accounts directory the board writes new accounts to,
// on the hub's volume, never the read-only mount of put accounts.
const { seedBedrockFrom, ensureSeedBedrock } = await import("../src/lib/hub-seed-bedrock");
const bedrock = seedBedrockFrom(process.env);
if (bedrock && "error" in bedrock) {
  console.error(`hub-seed: ${bedrock.error}, so none is made`);
} else if (bedrock) {
  const { openStore } = await import("../src/lib/store");
  const { newAccountsDir } = await import("../src/lib/repo-path");
  console.log(`hub-seed: ${await ensureSeedBedrock(openStore(db), bedrock, newAccountsDir())}`);
}
// Proof session (AFK-9601): the fixture identity a proof's steps answer as,
// made once where the chart names it (seed.proofSession, staging's values
// alone) and the store holds the fixture seed's stamp, the board's own record
// that every client on it is a fixture; checked at every boot. Its reach is
// no grant: the role world works it out from the board's record on each read.
const { proofSessionOn } = await import("../src/lib/proof-session");
if (proofSessionOn(process.env)) {
  const { openStore } = await import("../src/lib/store");
  const { ensureProofSession } = await import("../src/lib/hub-seed-proof-session");
  console.log(`hub-seed: ${await ensureProofSession(openStore(db))}`);
  // What to place next asked on Fixture (AFK-11171), which Proof session's scripted kick-off prepares.
  const { ensureFixturePlaceNext } = await import("../src/lib/hub-seed-place-next");
  console.log(`hub-seed: ${await ensureFixturePlaceNext(openStore(db))}`);
}
// The by-eye checks' set-up (AFK-4868): a stopped Fixture todo for each item
// that needs a state made, whose Start runs a scripted Do that makes it. Kept
// at every boot where the store holds the fixture seed's stamp, since the
// seed itself runs once and a board it made is kept.
{
  const { openStore } = await import("../src/lib/store");
  const { ensureByEyeTodos } = await import("../src/lib/hub-seed-by-eye");
  const { boardTimeZone } = await import("../src/lib/board-calendar");
  console.log(`hub-seed: ${await ensureByEyeTodos(openStore(db), boardTimeZone())}`);
}
await sql.end();
// On Postgres the store's pool would keep the process alive.
process.exit(0);
