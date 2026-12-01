import { openConnection, type Connection } from "../open";
import { noteChange, nudgeForWrite } from "../../live";

// Which database an instance opens is the instance's own business, and it is
// told: a hub gets HARNESS_DB from its chart, a scratch server from
// serve.sh, and `next build` gets `pglite:` from serve.sh and the hub
// image's build (prerendering imports the store, and would otherwise open —
// and migrate — the real board). Tests call openStore directly, and a binding
// a test file uses runs on `pglite:` too.
//
// So this default only ever governs an instance nobody configured: a `next
// dev` being vibed, or a script run bare. It gets a store of its own in
// memory, which starts empty and goes with the process — a session that
// needs products or todos to test a change creates them. (Until 2026-08-31
// every instance shared ~/.afk/afk.db, so a vibed dev server was one stray
// dispatch away from the real board. The 2026-08-25 decision that made it
// so, to stop the vibed instance showing fake data, is deliberately
// reversed: seeing the real board is what the deployed instance on :2350 is
// for.)
const DB_PATH = process.env.HARNESS_DB ?? "pglite:";

// Survive Next.js dev-server HMR and Next's per-bundle module copies: keep
// one connection on globalThis — the pool, the migrations, LISTEN and the
// per-connection caches — and build each store area's binding over it every
// time that binding is evaluated (AFK-1092). This module is the only opener,
// so every binding runs on the one connection with these options, whichever
// binding a process loads first (AFK-5228).
// `nudgeForWrite` is what makes an open page refetch the moment anything
// here writes (ADR 0032). It is the platform's store that gets it; a store a
// test or a script opens directly is left alone. The suite keeps it for a
// file's later tests wherever the file first sends a binding a statement
// (`keep`, AFK-2345), as it keeps a store opened before them.
const g = globalThis as unknown as { __afkConnection?: Connection };

// `next build` collects page data by importing the server's modules, this one
// among them, in a worker that sends the store nothing. There the connection
// opens, and migrates, only at a first statement, and never LISTENs: an
// in-memory PGlite opened at once was most of what that worker held in the
// hub image's build (AFK-4381). Next sets NEXT_PHASE before it starts that worker.
const BUILDING = process.env.NEXT_PHASE === "phase-production-build";
// The suite opens it at a first statement too, and LISTENs from then on: a
// test file that imports a binding and sends it nothing then keeps no store,
// so the pool's restart still serves every store the file opens, where a kept
// one made each a copy of a migrated schema (AFK-7068).
const TESTING = Boolean(process.env.VITEST);

/** The platform's one connection, which every binding in `bound/` is built over. */
export const connection: Connection = (g.__afkConnection ??= openConnection(
  DB_PATH,
  BUILDING ? { lazy: true, keep: true } : { onWrite: nudgeForWrite, onChange: noteChange, keep: true, lazy: TESTING },
));
