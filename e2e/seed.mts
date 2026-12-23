/**
 * The board afk's end-to-end test drives (AFK-1848): one product under a
 * client whose every session runs on a scripted Claude account (AFK-1369),
 * so an exploration it starts calls no model, needs no key and spends
 * nothing. Run before the server, on the store it will open: PGlite holds
 * its directory in one process at a time. It writes each journey's script,
 * keyed by its prompt, where the scripted sessions read it (AFK-1859).
 *
 *   AFK_HOME=<home> HARNESS_DB=pglite:<dir> npx tsx e2e/seed.mts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const home = process.env.AFK_HOME;
const dbPath = process.env.HARNESS_DB;
if (!home || !dbPath?.startsWith("pglite:/")) {
  console.error("e2e/seed.mts needs AFK_HOME and HARNESS_DB=pglite:<absolute dir>");
  process.exit(1);
}

// After the env is checked: repo-path.ts reads AFK_HOME as it loads.
const { openConnection, storeOver } = await import("../src/lib/store");
const { SCRIPTED_SCRIPTS } = await import("../src/lib/account-token");
const { seedJourneys } = await import("./journeys-seed");
const connection = openConnection(dbPath);
const store = storeOver(connection);

// The scripted CLI reads no token, but an account names a file, so it gets
// an obviously fake one of its own.
const tokenPath = path.join(home, "accounts", "e2e-scripted.token");
mkdirSync(path.dirname(tokenPath), { recursive: true });
writeFileSync(tokenPath, "not-a-real-token\n", { mode: 0o600 });
const account = await store.createAccount("E2E scripted", tokenPath, { provider: "scripted" });
await store.setPool({ kind: "all" }, [{ accountId: account.id }]);

const { client, product } = await seedJourneys(store, SCRIPTED_SCRIPTS);

// A Kiro seat (AFK-6742), on Kiro's stand-in key, whose GetUsageLimits the in-process stand-in answers
// once the sweep reads it, with two sessions' turns on afk's scripted ACP agent in its ledger: 20 credits
// at $0.04. It runs only its own product's work, so the journeys' sessions never pick it.
const { KIRO_STANDIN_KEY } = await import("../src/lib/kiro-stub");
const kiroToken = path.join(home, "accounts", "e2e-kiro.token");
writeFileSync(kiroToken, `${JSON.stringify({ apiKey: KIRO_STANDIN_KEY })}\n`, { mode: 0o600 });
// Its map serves Opus, Sonnet and Haiku and no Fable, so its product's roles default to Opus (AFK-7050).
const kiro = await store.createAccount("Studio seat", kiroToken, {
  provider: "kiro",
  providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
  modelMap: { "claude-opus-5-5": "claude-opus-5.5", "claude-sonnet-5-5": "claude-sonnet-5.5", "claude-haiku-5-5": "claude-haiku-5.5" },
});
// A Kiro seat with no cap (AFK-7193), whose GetUsageLimits the stand-in answers with Kiro's no-cap 999999 and
// 32.28 credits used. In no pool, so nothing runs on it; the sweep reads it as it reads every Kiro seat.
const { KIRO_STANDIN_UNCAPPED_KEY } = await import("../src/lib/kiro-stub");
const uncappedToken = path.join(home, "accounts", "e2e-kiro-uncapped.token");
writeFileSync(uncappedToken, `${JSON.stringify({ apiKey: KIRO_STANDIN_UNCAPPED_KEY })}\n`, { mode: 0o600 });
await store.createAccount("Open seat", uncappedToken, { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 } });
const onKiro = await store.createProduct("Kiro work", { clientId: client.id, ask: "Runs its sessions on a Kiro seat (AFK-6742).", todoPrefix: "KRW" });
await store.setPool({ kind: "product", id: onKiro.id }, [{ accountId: kiro.id }]);
const { scriptedKiroTurn } = await import("./kiro-seed");
for (const [n, credits] of [[1, 12.5], [2, 7.5]] as const) {
  const session = await store.createSession("product", onKiro.id, `Kiro exploration ${n}`);
  await store.setSessionSpawnAccount(session.id, kiro.id);
  const { init, result } = await scriptedKiroTurn(credits, 0.04);
  const event = await store.appendSessionEvent(session.id, "sdk", result);
  await store.recordTurnSpend({
    sessionId: session.id,
    eventSeq: event.seq,
    at: event.createdAt,
    cumUsd: Number(result.total_cost_usd),
    modelUsage: result.modelUsage as never,
    cliProcess: String(init.messaging_socket_path ?? `kiro:${n}`),
    accountId: kiro.id,
  });
  await store.setSessionStatus(session.id, "ended");
}

// An exploration on Kiro work that ended before it started (AFK-8599): no turn, so no engine said and no handle.
await store.setSessionStatus((await store.createSession("product", onKiro.id, "Kiro exploration never started")).id, "ended");

// A todo pinned to a Kiro seat of its own (AFK-7264), on the same stand-in key in a token file of its own
// (an account's token path is unique), in the pool of a product of its own so the client may run on it.
// Iced, so no sweep starts its Do on this board.
const replayToken = path.join(home, "accounts", "e2e-kiro-replay.token");
writeFileSync(replayToken, `${JSON.stringify({ apiKey: KIRO_STANDIN_KEY })}\n`, { mode: 0o600 });
const replaySeat = await store.createAccount("Dev Squad Kiro", replayToken, {
  provider: "kiro",
  providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
  modelMap: { "claude-opus-5-5": "claude-opus-5.5" },
});
const replay = await store.createProduct("Kiro replay", { clientId: client.id, ask: "Replays Dos on a Kiro seat (AFK-7264).", todoPrefix: "KRP" });
await store.setPool({ kind: "product", id: replay.id }, [{ accountId: replaySeat.id }]);
const pinnedTodo = await store.createTodo(replay.id, "Replay a Do on the Kiro seat", { creator: "human" });
await store.setTodoAccount(null, pinnedTodo.id, replaySeat.id);
await store.setTodoIced(null, pinnedTodo.id, true);

// A Kiro seat on its holder's sign-in, which Identity Center has ended (AFK-8032): its secret holds a refresh token the
// stand-in Identity Center answers "Resource not found", and its mark is stamped as the renewal stamps it, since the
// renewal's first tick comes ten minutes after boot. In no pool, so nothing runs on it; Settings › Model accounts shows
// its row's line, and the Inbox its credential item, which a Mac's one person gets whoever holds the seat.
const { IDC_STANDIN_PROFILE_ARN } = await import("../src/lib/idc-stub");
const endedToken = path.join(home, "accounts", "e2e-kiro-ended.token");
writeFileSync(
  endedToken,
  `${JSON.stringify({
    signIn: "true",
    clientId: "standin-client-ended",
    clientSecret: "standin-client-secret-ended",
    refreshToken: "aorStandinendedXfixture",
    idcRegion: "eu-west-2",
    startUrl: "https://fixture.awsapps.com/start",
    profileArn: IDC_STANDIN_PROFILE_ARN,
    clientSecretExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
  })}\n`,
  { mode: 0o600 },
);
const endedHolder = await store.signInPerson({ issuer: "https://fixture.invalid", subject: "kiro-ended-holder", name: "Kiro holder" });
await store.createAccount("Ended seat", endedToken, {
  holder: { id: endedHolder.id, name: endedHolder.name },
  provider: "kiro",
  providerSettings: {
    region: "eu-central-1",
    creditPrice: 0.04,
    signIn: {
      startUrl: "https://fixture.awsapps.com/start",
      idcRegion: "eu-west-2",
      profileName: "Stand-in seat",
      by: endedHolder.id,
      at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      endedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    },
  },
  modelMap: { "claude-opus-5-5": "claude-opus-5.5" },
});

// A subscription's week holding streams the gateway cut, re-priced as the hub's migration re-prices them (AFK-7169).
const { seedCutStreams } = await import("./meter-cut-seed");
const cutToken = path.join(home, "accounts", "e2e-cut-streams.token");
writeFileSync(cutToken, "not-a-real-token\n", { mode: 0o600 });
await seedCutStreams(connection, cutToken, client.id);

// A candidate a round on staging refused, and the fix todo the journey recorder keeps for it (AFK-7101).
const { seedReplayFix } = await import("./replay-fix-seed");
await seedReplayFix(connection, client.id);

// A milestone placed below the epic that holds its needs, its own todo a proof (AFK-8579).
const { seedProofWaiting } = await import("./plan-proof-waiting-seed");
await seedProofWaiting(connection, client.id);

// A Do parked on its own kind copy, second in the sandbox's queue (AFK-10914).
const { seedCopyWait } = await import("./copy-wait-seed");
await seedCopyWait(connection, client.id);

// A document holding a table, a code block and a diagram, to print (AFK-13840).
const { seedPrintDoc } = await import("./print-doc-seed");
await seedPrintDoc(connection, client.id);

// An artefact whose version names no place in Confluence, its publish held (AFK-14963).
const { seedPublishHeld } = await import("./publish-held-seed");
await seedPublishHeld(connection, client.id);

// An artefact holding a diagram, read and ready to send for review (AFK-14973).
const { seedArtefactReview } = await import("./artefact-review-seed");
await seedArtefactReview(connection, client.id);

// A trust todo of the Ops policy and one of the Security standard, named in one todo's body (AFK-11181).
const { seedAgreementTrust, seedTrustWords } = await import("./trust-words-seed");
await seedTrustWords(store, client.id);
// An unmanaged product's ops manager trust todo, which amends its Working agreement (AFK-11833).
await seedAgreementTrust(store, client.id);

// Titles and names longer than a phone's line (AFK-10684).
const { seedLongWords } = await import("./long-words-seed");
await seedLongWords(connection, client.id);

// A four-step Ask whose circles are measured against their first lines (AFK-11179).
const { seedAskLines } = await import("./ask-lines-seed");
await seedAskLines(store, client.id);

// A Team in the Inbox with requests not raised, raised and answered, for its still (AFK-14974).
const { seedTeamItem } = await import("./team-item-seed");
await seedTeamItem(store, client.id);

// A click op on the board's own stand-in platform, which journey AFK-10217 approves and signs in to (AFK-10221).
// On a product of its own, so the Journeys product's refs and lists stay as the other journeys read them.
const { seedClickOp } = await import("./click-op-seed");
const clickOps = await store.createProduct("Click ops", { clientId: client.id, ask: "Holds the click op journey AFK-10217 approves (AFK-10221).", todoPrefix: "COP" });
await seedClickOp(store, clickOps, process.env.AFK_BOARD_ORIGIN?.split(",")[0].trim() || `http://127.0.0.1:${process.env.E2E_PORT ?? "2899"}`);

// Vercel's stand-in (AFK-6275, AFK-6274): team acme with project acme-web,
// which the tier's Connect Vercel installs on.
const { vercelStubWorld } = await import("../src/lib/delivery/vercel-stub");
writeFileSync(path.join(home, "vercel-stub.json"), JSON.stringify(vercelStubWorld("acme", "acme-web", [])) + "\n");

console.log(JSON.stringify({ account: account.id, client: client.id, product: product.id, slug: product.slug }));
process.exit(0);
