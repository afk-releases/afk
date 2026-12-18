import { JOB_PROFILE, productJobOf } from "./job-profiles";
import { isRealBoard, repoDirName } from "./repo-path";

/**
 * What a session is called to its peers, and how a peer tells its own from
 * everybody else's.
 *
 * `ListAgents` is machine-wide and cannot be filtered: it names every local
 * Claude session, whatever product or client it belongs to, and the CLI
 * exposes no scope to narrow it by. So the scope has to travel in the name,
 * which is the one part of a peer's identity the platform can set — the CLI's
 * `--name` sets exactly the identity `ListAgents` reports and `SendMessage`
 * addresses.
 *
 * Left unset, a name is the session's working directory basename plus a
 * suffix, and that is not good enough to decide anything: every session the
 * platform starts outside a ready workspace stands in `~/.afk`, which names
 * it `afk-02` — indistinguishable from a session on the product whose slug is
 * `afk`. The platform's own product is that product, so the ambiguity is not
 * hypothetical.
 *
 * The separator is the whole mechanism. A slug is sanitised to
 * `[a-z0-9._-]` (repo-path.ts), so `/` cannot occur in one, and a name's
 * first segment is therefore unambiguous: `afk/do/AFK-34` belongs to `afk` and
 * `afk-web/do/AFKW-2` does not, where a hyphen would have made one a prefix of
 * the other. Same-product is equality, never a prefix test.
 *
 * Names are deterministic from the spec, never allocated: a resumed session
 * rebuilds the same name, and nothing has to be stored or reclaimed. Two
 * sessions can therefore end up sharing one — a Do session started twice on
 * a todo, or a zombie beside its replacement — which the CLI already handles
 * by listing both with a disambiguating `[ref]`. That is the rare case
 * paying for itself, rather than every name carrying a suffix to prevent it.
 */

/** Separates the scope from what the session is. Impossible inside a slug. */
const SCOPE = "/";

/**
 * Which afk a session belongs to, as the outermost segment of its name, or
 * nothing when it belongs to the real board (AFK-387).
 *
 * `ListAgents` does not know which afk spawned a session any more than it
 * knows which product: it reads one registry for the whole machine. A dev
 * server started in a worktree, and above all one on a copy of the real
 * board, holds a product with exactly the slug the real one has, so without
 * this its sessions are named `afk/do/AFK-…` and its briefings tell them that
 * the real board's sessions are their peers. A session doing verification
 * work in a scratch instance would announce its imaginary landing to real
 * sessions, as the landing protocol tells it to.
 *
 * So an instance whose store is anything but the real board's (`isRealBoard`) — the
 * in-memory store an unconfigured dev server opens, a scratch server's PGlite
 * directory, a tier's schema, or a copy — prefixes
 * every name and every peer prefix: `dev-2393/afk/do/AFK-34`. The briefing's
 * "the ones working this product are named X…" then leaves out the real
 * board by construction, and a real session reads the tag as not its own.
 * The port is the one Next says it bound (`PORT`), since that is what tells
 * two scratch servers apart and says where to look. `AFK_URL` is left out
 * on purpose: a scratch server started from a real session's shell inherits
 * the real origin there.
 *
 * `pglite:` named outright is left bare, and so is the suite's run on a
 * real Postgres (a URL asking for a schema per store, `search_path=…*`,
 * AFK-654). They are tests, `next build` and the eval
 * generator, none of which spawns a peer, and tagging them would put the tag
 * in every expected name and in the briefings the eval suite records.
 *
 * Read on every call rather than once at load, like the environment it
 * comes from, so a test can set it.
 */
export function instanceScope(): string {
  const db = process.env.HARNESS_DB;
  if (db === "pglite:" || /search_path=[^&]*\*/.test(db ?? "")) return "";
  if (isRealBoard(db)) return "";
  const port = Number(process.env.PORT);
  return `${Number.isInteger(port) && port > 0 ? `dev-${port}` : "dev"}${SCOPE}`;
}

export { isRealBoard };

/**
 * The scope this instance's names carried before it became the real board
 * (AFK-10249), which the real board still reads as its own: `dev-<PORT>/`.
 * The local sample's hub ran as a fixture board, so a session adopted across
 * its change keeps the name and the peers' names its CLI was started with,
 * and messages stored before it say who sent them that way. Only this
 * instance's own port is read so: a scratch server's names carry a port of
 * their own, and stay another instance's. Null anywhere but the real board,
 * and for the suite's stores, which never had a scope.
 */
export function formerScope(): string | null {
  if (instanceScope()) return null;
  const db = process.env.HARNESS_DB;
  if (db === "pglite:" || /search_path=[^&]*\*/.test(db ?? "")) return null;
  const port = Number(process.env.PORT);
  return Number.isInteger(port) && port > 0 ? `dev-${port}${SCOPE}` : null;
}

/** A name as this instance names it now: the real board drops its {@link formerScope}. */
export function currentName(name: string): string {
  const former = formerScope();
  return former && name.startsWith(former) ? name.slice(former.length) : name;
}

/**
 * What follows this instance's scope in a name, or null where the name is
 * another instance's: what a parser of peers' names splits.
 */
export function withinScope(name: string): string | null {
  const scope = instanceScope();
  const now = currentName(name);
  return now.startsWith(scope) ? now.slice(scope.length) : null;
}

/**
 * What a product's session is there to do, as the segment after its slug
 * (AFK-416). The briefing's peer protocol sends different moments to
 * different jobs, and a job the name does not carry is one a peer cannot
 * route by: a Do was `afk/AFK-387` and an exploration `afk/AFK-174`, so every
 * Do announced its landing to every exploration on the product.
 *
 * Four, split along exactly the line the protocol draws. `do` builds and
 * hears every moment. `explore`, `pass` (architecture and UX) and `role` (all
 * four standing roles) design, and hear a builder's plan and nothing after
 * it. A fifth, `chat`, names only a todo Chat from before AFK-661 retired it,
 * wherever history still says who wrote something. A sixth, `verify`
 * (AFK-1746), is a Verify, named by the todo whose change it reviews
 * (`afk/verify/AFK-34`): it builds and designs nothing, so the briefings
 * list it nowhere and it hears no announcement. A `check` (AFK-10942) is
 * afk's go-ahead check, named by the todo whose plan it answers, and hears
 * none either, nor does a `reader` (AFK-14297), a filed conversation's, at
 * its client.
 * Finer segments would name more on the `ListAgents` row and give the
 * briefing more prefixes to list for no difference in what is sent.
 */
export type PeerJob = "do" | "chat" | "explore" | "pass" | "role" | "verify" | "driver" | "check" | "reader";

/** The jobs that land code: they owe the announcements, and hear every one. */
export const BUILDING_JOBS: readonly PeerJob[] = ["do"];

/**
 * A product session's job, from its row: a todo's session is a Do unless it
 * was a Chat, and at product altitude the mode names a pass or a role, or
 * nothing for an exploration — whose family is its profile's (`job-profiles.ts`).
 */
export function peerJob(altitude: "product" | "todo", mode: string | null): PeerJob {
  if (altitude === "todo") return mode === "chat" ? "chat" : "do";
  return JOB_PROFILE[productJobOf(mode)].family;
}

/**
 * A session belonging to a product: its slug, its job, then which one —
 * a todo ref (`afk/do/AFK-34`), or the session's own ref (`afk/explore/AFK-174`),
 * since every exploration, pass and role is minted one at birth. An
 * exploration born before that is minted one when it is revived (AFK-177);
 * until then it has none and is the altitude itself (`afk/explore/product`).
 */
export function productSessionName(slug: string, job: PeerJob, what: string): string {
  return `${productPeerPrefix(slug)}${job}${SCOPE}${what}`;
}

/**
 * What every session on this product is called, and nothing else is — the
 * literal string a session compares a `ListAgents` row against. Stated to
 * sessions as fact in their briefing, so the filter is a comparison rather
 * than an inference about directory names.
 */
export function productPeerPrefix(slug: string): string {
  return `${instanceScope()}${slug}${SCOPE}`;
}

/**
 * A session at client altitude. The first segment is the constant `client`
 * rather than a slug of the client's name, because a client has no slug and
 * inventing one to name a session would be a second identifier to keep true.
 * A product slugged `client` would be read as this scope; nothing stops that,
 * and nothing depends on it — a client session writes no code, so the worst
 * a mistaken peer gets is an answer saying so.
 *
 * The second segment is the session's own ref (`client/OWN-12`), which says
 * which exploration it is; a client exploration born before refs has none
 * until it is revived (AFK-177), and falls back to the client's name
 * (`client/personal`).
 */
export function clientSessionName(clientName: string, ref?: string | null): string {
  return `${instanceScope()}client${SCOPE}${ref ?? repoDirName(clientName)}`;
}

/**
 * The catalogue probe (`fetchModels`) — a spawned CLI that answers the init
 * handshake and dies. It is not a session, but it is a process `ListAgents`
 * can catch mid-life, and unnamed it would stand in `~/.afk` and appear as
 * one more `afk-xx`. Named, it is visibly not a peer.
 */
export const PROBE_SESSION_NAME = `platform${SCOPE}models`;

/**
 * Whether a session's name is a Do's (`afk/do/AFK-34`, or a scratch
 * instance's `dev-2393/afk/do/AFK-34`): its job is the segment before the
 * last. What a peer is told depends on it, since only a Do can `wait_for`
 * (AFK-1649).
 */
export function isDoName(name: string): boolean {
  const parts = name.split(SCOPE);
  return parts.length >= 3 && parts[parts.length - 2] === "do";
}
