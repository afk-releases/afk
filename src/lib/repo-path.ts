import path from "node:path";
import { homedir, tmpdir } from "node:os";

/**
 * Where the platform keeps its workspaces, and how a product maps to one.
 *
 * This module holds no state and imports nothing of ours, so both the store
 * and the workspace scaffolder can derive the same answer without a cycle —
 * which is the point: a workspace path is *derived*, never assigned. A path
 * nobody records is a path that cannot drift, go stale, or be filled in by
 * hand.
 */
/** The real board's home, and only the real board's (`afkHome`). */
export const REAL_AFK_HOME = path.join(/*turbopackIgnore: true*/ homedir(), ".afk");

/**
 * Is this instance the real board? `AFK_REAL_BOARD` says so outright where
 * it is set (AFK-1930): the hub chart's `realBoard` value renders it, false
 * on a fixture hub and true once the real board is restored onto one, whose
 * store is no longer at the M5's address.
 *
 * Unset, `db` decides: database `afk` on afk-pg, as the M5's plist names it
 * (`postgres://afk@127.0.0.1:5442/afk`), with no schema of its own
 * (AFK-653). The tier's `afk_tier`, a rehearsal's schema and a copy anywhere
 * else are not, and neither is a store on PGlite. The cutover (AFK-815)
 * removes this fallback.
 */
export function isRealBoard(
  db: string | undefined = process.env.HARNESS_DB,
  flag: string | undefined = process.env.AFK_REAL_BOARD,
): boolean {
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  if (flag) throw new Error(`AFK_REAL_BOARD is ${JSON.stringify(flag)}: it is 1, true, 0 or false, or unset`);
  if (!db || !/^postgres(ql)?:\/\//.test(db)) return false;
  const url = new URL(db);
  return (
    ["127.0.0.1", "localhost"].includes(url.hostname) &&
    url.port === "5442" &&
    url.pathname === "/afk" &&
    !url.searchParams.has("search_path")
  );
}

/**
 * Everything the platform keeps on disk hangs off one root. `AFK_HOME` moves
 * it, which is what makes the layout testable: a sandbox root plus a sandbox
 * `HARNESS_DB` is a whole second platform, and the alternative — deriving
 * these from `homedir()` — means the only way to exercise a workspace
 * migration is to perform it on the live one.
 */
export const AFK_HOME = afkHome();

/**
 * Which home an instance hangs everything off, decided by which store it
 * opened (AFK-884).
 *
 * Every sweep a server starts at boot judges the files under its home against
 * its store: a simulator set, a screen, a runner log, a lander's clone whose
 * session or todo the store does not know is one that can never come back, so
 * it goes. That judgement is only sound when the home and the store are the
 * same platform's. On 12 Oct 2026 a scratch `next dev` booted without
 * `AFK_HOME` paired the real `~/.afk` with a fresh, empty store, and its
 * simulator sweep deleted a real ended session's set within seconds.
 *
 * So the real home is the real board's alone. `AFK_HOME` unset, the real
 * board (`isRealBoard`) gets `~/.afk`; anything else gets a home of its own
 * beside its database — `.afk-dev-home` next to a PGlite directory, in the
 * working directory for a Postgres URL or an in-memory store, a temporary
 * directory under the suite — and starts as empty as its store. `AFK_HOME` set, it is used as
 * given, except that an instance whose store is not the real board refuses to
 * load on the real home at all, as `instanceScope()` keeps such an instance's
 * sessions out of the real board's names. `pglite:` in memory is spared the
 * refusal: it is `next build` and tests, which start no sweep.
 *
 * The default Claude account's token (`DEFAULT_ACCOUNT_TOKEN_PATH`) stays
 * pinned to the real home whatever this says, for the reason given beside
 * it. Every other secret (`newAccountsDir`, `CREDENTIALS_DIR`, `SECRETS_DIR`)
 * lives in this home, the real board's included.
 */
export function afkHome(env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): string {
  const db = env.HARNESS_DB;
  const given = env.AFK_HOME;
  if (given) {
    if (
      path.resolve(/*turbopackIgnore: true*/ cwd, given) === REAL_AFK_HOME &&
      !isRealBoard(db, env.AFK_REAL_BOARD) &&
      db !== "pglite:" &&
      !env.VITEST
    ) {
      throw new Error(
        `AFK_HOME is the real board's home (${REAL_AFK_HOME}), but this instance's store (${db ?? "pglite:"}) ` +
          "is not the real board: its sweeps would judge the real board's files against a store that knows none of them. " +
          "Unset AFK_HOME to keep a home of its own beside its database, or point it at a scratch directory.",
      );
    }
    return given;
  }
  if (isRealBoard(db, env.AFK_REAL_BOARD)) return REAL_AFK_HOME;
  if (env.VITEST) return path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-home");
  if (db?.startsWith("pglite:") && db !== "pglite:") {
    const dir = db.slice("pglite:".length);
    return path.join(/*turbopackIgnore: true*/ path.dirname(path.resolve(/*turbopackIgnore: true*/ cwd, dir)), ".afk-dev-home");
  }
  return path.join(/*turbopackIgnore: true*/ cwd, ".afk-dev-home");
}

/**
 * Each session runner's log, `<session id>.log` (AFK-659): the runner's own
 * lines and its CLI's stderr, which no longer pass through the server.
 */
export const RUNNERS_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-runners") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "runners");

/** Where product workspaces live — see productWorkspacePath. */
export const PRODUCTS_ROOT = path.join(/*turbopackIgnore: true*/ AFK_HOME, "products");

/**
 * Each session's secrets from OpenBao (AFK-643): `<id>/credentials/<VAR>`,
 * the files its credentials' variables name, and `<id>/bao-token`, its
 * token, kept so afk can renew and revoke it across its own restarts. Mode
 * 600 in directories of 700. Removed once the session is over, not on a rest.
 */
export const SESSION_SECRETS_ROOT = process.env.VITEST
  ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-session-secrets")
  : path.join(/*turbopackIgnore: true*/ AFK_HOME, "session-secrets");

/**
 * Where demo clips live (AFK-518, adr/0050): one directory per deck, one
 * `<slide id>.mp4` per journey slide that was recorded. Under `AFK_HOME`, so
 * a scratch server's clips are its own.
 */
export const CLIPS_ROOT = path.join(/*turbopackIgnore: true*/ AFK_HOME, "clips");

/**
 * What a session in a cell sends with a tool call that names its files
 * (AFK-962, `uploads.ts`): `<session id>/<call>/…`, written as the call
 * arrives and removed once it is answered.
 */
export const UPLOADS_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-uploads") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "uploads");

/**
 * Where each live session's `playwright` config is written (AFK-613): one
 * `<session id>.json` naming its Chrome's debugging port, removed when the
 * session ends. Under `AFK_HOME`, so a scratch server's are its own. Under
 * the suite, a temporary directory instead: tests start sessions on real
 * specs, and the suite sets no `AFK_HOME`, so they wrote into `~/.afk`.
 */
export const SCREENS_ROOT = process.env.VITEST
  ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-screens")
  : path.join(/*turbopackIgnore: true*/ AFK_HOME, "screens");

/**
 * Each session's own simulator device set (AFK-611): `<session id>/`, holding
 * the one device it cloned or created, kept while the session can come back
 * and deleted once it cannot. Under the suite, a temporary directory, as
 * `SCREENS_ROOT` is.
 */
export const SIMS_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-sims") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "sims");

/**
 * Each session's own scratch directory (AFK-2132): `<session id>/`, handed
 * to it as `AFK_SCRATCH`, where its clones and working files go, kept while
 * the session can come back and deleted once it cannot
 * (`session-scratch.ts`). Beside `AFK_HOME` rather than in it, so a fence
 * on `~/.afk` doesn't stop a session deleting its own clone; under the home directory rather than `/tmp`, so
 * Colima's VM sees it. Under the suite, a temporary directory, as
 * `SCREENS_ROOT` is.
 */
export const SCRATCH_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-scratch") : `${path.resolve(/*turbopackIgnore: true*/ AFK_HOME)}-scratch`;

/**
 * Each product's and client's auto-memory folder (AFK-657):
 * `products/<id>/` and `clients/<id>/`, named to every session as its
 * `autoMemoryDirectory` and kept in step with the store by its runner. A
 * copy, not the record: the store holds the files. Under the suite, a
 * temporary directory, as `SCREENS_ROOT` is.
 */
export const MEMORY_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-memory") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "memory");

/**
 * afk's own git remote (AFK-650): a bare repo per product repo,
 * `<slug>/<repo>.git`, served at `/git/`. Under the suite, a temporary
 * directory, as `SCREENS_ROOT` is.
 */
export const GIT_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-git") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "git");

/**
 * Tools afk fetches for itself on first use (AFK-611): its pinned
 * idb-companion, which brew's older one cannot stand in for. Not moved under
 * the suite: nothing in it fetches.
 */
/**
 * The lander's working clones (AFK-648, ADR 0059), `<slug>/<repo>`: where it
 * rebases a branch onto main and from which its checks' containers mount the
 * candidate. Under `AFK_HOME`, which must be under the home directory for
 * Colima's VM to see it: Colima shares the home directory, not `/tmp`.
 */
export const LANDER_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-lander") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "lander");

/**
 * Agent image builds (AFK-641): `docker/`, the DOCKER_CONFIG they push to Zot
 * with (afk's buildx builder on the cluster's BuildKit, and Zot's push
 * sign-in), and `clones/`, where each build reads its repo at the commit it
 * builds. Under `AFK_HOME` for the same reason as the lander's.
 */
export const IMAGES_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-images") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "images");

export const TOOLS_ROOT = path.join(/*turbopackIgnore: true*/ AFK_HOME, "tools");

/**
 * The Mac service's coordinator (AFK-646): the key it signs join codes and
 * agents' tokens with, `coordinator.key`. Under `AFK_HOME`, so each instance
 * signs its own and the integration tier's survives its board being
 * re-seeded; under the suite, a temporary directory.
 */
/** The key design links are signed with (AFK-845, `design-links.ts`), under this afk's own home. */
export const DESIGN_LINKS_KEY = process.env.VITEST
  ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-design-links.key")
  : path.join(/*turbopackIgnore: true*/ AFK_HOME, "design-links.key");

export const MAC_SERVICE_ROOT = process.env.VITEST
  ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-mac-service")
  : path.join(/*turbopackIgnore: true*/ AFK_HOME, "mac-service");

/** Cells' keys (AFK-811): the one that signs join and cell tokens, and the one OpenBao's `jwt-cells` mount trusts. */
export const CELLS_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-cells") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "cells");

/** A deck's clip directory. */
export function deckClipsDir(deckId: string): string {
  return path.join(/*turbopackIgnore: true*/ CLIPS_ROOT, deckId);
}

/** Where a journey's recorded clips live (AFK-1861), one file per recording, beside the decks' clips. */
export function journeyClipsDir(journeyId: string): string {
  return path.join(/*turbopackIgnore: true*/ CLIPS_ROOT, "journeys", journeyId);
}

/** A journey recording's clip, by the file its row names. */
export function journeyClipPath(journeyId: string, file: string): string {
  return path.join(/*turbopackIgnore: true*/ journeyClipsDir(journeyId), path.basename(file));
}

/** The file name a journey slide's clip is written under — what the slide records (`clip_file`). */
export function clipFileName(slideId: string): string {
  return `${slideId}.mp4`;
}

/** Where the clip a slide names is, on its deck. The root is never stored, so `AFK_HOME` can move. */
export function clipPath(deckId: string, file: string): string {
  return path.join(/*turbopackIgnore: true*/ deckClipsDir(deckId), path.basename(file));
}

/**
 * Where Claude account tokens live (AFK-428): one `<slug>.token` per account,
 * mode 600, written from Settings and never read back to a browser.
 *
 * Deliberately *not* under `AFK_HOME`. That root moves board state so a
 * scratch dev server can be a whole second platform; a token is a credential
 * for this machine, not board state. Pinned here, a scratch server seeded
 * with the default account runs on the real token, just as it ran on the
 * Keychain login before accounts existed. Under `AFK_HOME`, every session it
 * spawned would fail for want of a file, because a missing token has no
 * fallback.
 */
export const ACCOUNTS_DIR = path.join(/*turbopackIgnore: true*/ homedir(), ".afk", "accounts");

/**
 * Where a new account's token file goes, where afk's own secrets aren't in
 * OpenBao (AFK-1054): this instance's own home, which on the M5's real board
 * is `ACCOUNTS_DIR` itself. A test copy that wrote its accounts into the real
 * `~/.afk/accounts` stranded each key there once its board went, where no
 * session may read or delete it; and the real board restored onto a hub
 * (AFK-1930) has `ACCOUNTS_DIR` under the process's `HOME`, where the chart
 * mounts the default account read-only. Only a new account's: the default
 * still reads the pinned `DEFAULT_ACCOUNT_TOKEN_PATH`, which is what keeps a
 * test copy's sessions spawning.
 */
export function newAccountsDir(): string {
  return path.join(/*turbopackIgnore: true*/ AFK_HOME, "accounts");
}

/**
 * Where credential files live (AFK-438): `<product-slug>/<name>` for a
 * product's, and `clients/<client-slug>/<name>` for a client's (AFK-607),
 * mode 600 in directories of 700, written from the owner's Credentials card
 * (or an ask's paste slot) where afk is not on OpenBao, and handed to a
 * spawn by path only. Under this instance's own home, as `newAccountsDir` is
 * for an account's key: `~/.afk/credentials` on the M5's real board, and a
 * copy's own (AFK-1224), so none outlives the copy where no session may
 * delete it. A row keeps the path it was written at.
 */
export const CREDENTIALS_DIR = path.join(/*turbopackIgnore: true*/ AFK_HOME, "credentials");

/**
 * afk's own secrets (AFK-649), at mode 600 in a directory of 700, read by
 * afk's server and handed to no session: the git-of-record App's key, the
 * lander's signing key, a call's helper files outside a session
 * (`account-helpers/<id>/`), a delivery secret held as a file and the
 * build-secret HMAC key. `AFK_SECRETS_DIR` names it where it is set (the
 * hub's volume), and a test gets a temp directory. Otherwise it is this
 * instance's home's `secrets/`: `~/.afk/secrets` on the M5's real board, and
 * a copy's own (AFK-1224), where a test copy makes its own keys, holds no
 * App key, and leaves none of the board's paid keys behind it.
 */
export const SECRETS_DIR =
  process.env.AFK_SECRETS_DIR ??
  (process.env.VITEST
    ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-secrets")
    : path.join(/*turbopackIgnore: true*/ AFK_HOME, "secrets"));

/** The token the default account was seeded with — AFK-421's `claude setup-token`. */
export const DEFAULT_ACCOUNT_TOKEN_PATH = path.join(/*turbopackIgnore: true*/ ACCOUNTS_DIR, "probe.token");

/**
 * The one and only workspace location for a product, derived from its slug.
 *
 * The slug is frozen at creation and never rewritten — not by a rename, not
 * by any tool — so it is as stable a key as the id, and unlike the id it is
 * something you can type. It replaces the ref in exactly the one role the ref
 * was load-bearing for: a readable, immutable name for a directory. The path
 * itself is still never stored, so the root can move (AFK_HOME) and no row
 * can point a product at an arbitrary place on disk.
 *
 * This is a *container*, not a checkout: a product holds one or more repos
 * (an API and a UI are two repos of one product), each a directory inside it.
 * Uniform at every count, including one — the shape does not depend on how
 * many repos it happens to hold today.
 */
export function productWorkspacePath(slug: string): string {
  return path.join(/*turbopackIgnore: true*/ PRODUCTS_ROOT, slug);
}

/** One repo of a product: its name is its directory inside the container. */
export function productRepoPath(slug: string, name: string): string {
  return path.join(/*turbopackIgnore: true*/ productWorkspacePath(slug), repoDirName(name));
}

/**
 * A name reduced to something safe to be a directory segment — the slug *is*
 * the path, so a name that escapes the container is not a naming mistake but
 * a traversal. Falls back to "app" rather than throwing: a product born from
 * a title of pure punctuation still deserves a workspace.
 */
export function repoDirName(name: string): string {
  const safe = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64);
  return safe || "app";
}

/**
 * A product's slug, from its name at creation: its directory name, and the
 * name a cell is told and asks by, so it keeps to a cell's grammar
 * (`PRODUCT_SLUG` in `cells/names.ts`), a DNS label's characters. A dot or an
 * underscore a repo's directory may keep becomes a hyphen here: a slug a cell
 * refuses starts no session of its product (AFK-10741). Uniqueness is the
 * store's job — see createProduct, which suffixes a collision rather than
 * refusing the name a human chose, within `PRODUCT_SLUG_MAX`.
 */
export function productSlug(name: string): string {
  const safe = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, PRODUCT_SLUG_MAX)
    .replace(/-+$/, "");
  return safe || "app";
}

/** The longest slug a cell takes: a DNS label's 63 characters. */
export const PRODUCT_SLUG_MAX = 63;

export interface RepoRef {
  /** Forge host, e.g. "github.com" — "" when the URL carries none. */
  host: string;
  owner: string;
  name: string;
}

/**
 * Pull host/owner/name out of any git URL — https, ssh, scp-style, with or
 * without a .git suffix. Path segments are sanitised because they become
 * directory names.
 */
export function parseRepoUrl(url: string): RepoRef {
  const cleaned = url
    .trim()
    .replace(/\.git$/, "")
    .replace(/^ssh:\/\//, "")
    .replace(/^git@([^:]+):/, "$1/")
    .replace(/^[a-z+]+:\/\//, "");
  const parts = cleaned.split("/").filter(Boolean);
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, "-");
  const name = safe(parts.pop() ?? "repo");
  const owner = safe(parts.pop() ?? "misc");
  const host = parts.shift() ?? "";
  return { host, owner, name };
}

/**
 * Transports to try when cloning, in order: exactly what was supplied first —
 * a URL the human or agent chose is the best guess at what authenticates —
 * then the same repo over the other transport.
 *
 * A store full of `https://` URLs on a machine whose git credentials are ssh
 * keys (or the reverse) would otherwise be unclonable, with the URL scheme
 * standing in for an auth decision it was never chosen to express.
 */
export function cloneCandidates(url: string): string[] {
  const trimmed = url.trim();
  const { host, owner, name } = parseRepoUrl(trimmed);
  if (!host) return [trimmed];
  const alternatives = [
    `git@${host}:${owner}/${name}.git`,
    `https://${host}/${owner}/${name}.git`,
  ];
  return [trimmed, ...alternatives.filter((c) => c !== trimmed)];
}

/**
 * The product whose workspace a path is inside — its slug — or null.
 *
 * The inverse of `productWorkspacePath`, and the same doctrine read
 * backwards: the slug is the one readable, immutable name a place on disk
 * has, so a path under the products root names a product without anything
 * having stored that path.
 *
 * It exists for the one question afk cannot answer any other way (AFK-320):
 * an eval run reports its cost from a shell that has no session, and a
 * terminal-drawer shell is given a cwd and nothing else. The cwd is then the
 * only fact there is about which product's money was spent. A name literal
 * would do for `afk` itself and break on a rename; this breaks on nothing and
 * serves every product.
 *
 * Null wherever the path is not under the root — a worktree in a scratchpad,
 * a clone somewhere of your own — and the caller records no product rather
 * than guessing one. The path is resolved first, so `..` cannot walk out of
 * the root and back in under a slug that is not really its own.
 */
export function productSlugAt(cwd: string): string | null {
  const relative = path.relative(PRODUCTS_ROOT, path.resolve(/*turbopackIgnore: true*/ cwd));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep)[0] || null;
}

/** Where todos' stills are kept (AFK-1866): one screenshot per still, by its id. */
export const STILLS_ROOT = process.env.VITEST ? path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-test-stills") : path.join(/*turbopackIgnore: true*/ AFK_HOME, "stills");

/** A still's screenshot, by the file its row names. */
export function stillPath(file: string): string {
  return path.join(/*turbopackIgnore: true*/ STILLS_ROOT, path.basename(file));
}
