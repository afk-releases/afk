import { createHash, createPublicKey, createVerify } from "node:crypto";
import type { AllowListSpec } from "../domain/delivery-chains";

/**
 * The environment's half of its Dos' driver (AFK-1367): reading a token the
 * hub that deployed it signed (`environment-token.ts` mints them). Nothing
 * here touches the store, so the gate reads it cheaply.
 *
 * On by `AFK_ENVIRONMENT_DRIVER_KEY`, the hub's public key as
 * `${hub.environment-key}` gives it, beside `AFK_ENVIRONMENT_HOST`, this
 * environment's own host: a token is taken only for that host. A board with
 * neither, every real hub and Mac, takes none.
 */

export const ENVIRONMENT_TOKEN_PREFIX = "afkenv1.";
/** How long one lives: a token claiming longer is refused, whoever signed it. */
export const ENVIRONMENT_TOKEN_TTL_S = 24 * 3600;

/**
 * A proof driver's kind (AFK-6794, the Security standard's *Staging,
 * promotion and rollback*): a token minted for one Do session's reads of a
 * staging board, which the board serves GET and HEAD alone. It sits in the
 * signed body after the expiry, `afkenv1.<host>.<issued>.<expiry>.proof`, so
 * a board that predates it reads no expiry there and refuses it.
 */
export const PROOF_KIND = "proof";

/**
 * A proof's steps kind (AFK-7224, the Security standard's *Staging,
 * promotion and rollback*): a token minted for one Do session to take a
 * proof's steps on a staging board, which the board reads as Admin of its
 * fixture clients alone (`driverReaches`, `proxy.ts`). In the same place
 * as {@link PROOF_KIND}, so a board older than it refuses it.
 */
export const STEPS_KIND = "steps";

/**
 * The leasing session's ref a proof's steps token carries (AFK-9601), after
 * its kind: `afkenv1.<host>.<issued>.<expiry>.steps.<REF>`, a todo's ref as
 * the hub's lease record names it. A board names Proof session only for a
 * steps token that carries one; one without stays the steps driver.
 */
export const STEPS_REF = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;

/** What a request's driver token says: the host it is for, whether it is a proof's read-only one or a proof's steps, and the ref of the session a steps token was leased to, where it carries one. */
export interface DriverToken {
  host: string;
  proof: boolean;
  steps: boolean;
  session?: string;
}

/**
 * The host a driver token names, and its kind, where it is signed by the
 * hub whose key this is (`environmentKey`'s form) and unexpired; null otherwise.
 */
export function readEnvironmentToken(token: string, key: string, now = Date.now()): { host: string; issued: number; expires: number; proof: boolean; steps: boolean; session?: string } | null {
  const m = /^(afkenv1\.([a-z0-9.-]+)\.(\d+)\.(\d+)(\.[a-z]+)?(?:\.([A-Z][A-Z0-9-]*))?)\.([0-9a-f]+)$/.exec(token);
  if (!m) return null;
  const [, body, host, issued, expires, kind, session, sig] = m;
  if (kind && kind !== `.${PROOF_KIND}` && kind !== `.${STEPS_KIND}`) return null;
  // A session's ref rides on a proof's steps alone (AFK-9601).
  if (session !== undefined && (kind !== `.${STEPS_KIND}` || !STEPS_REF.test(session))) return null;
  const at = Math.floor(now / 1000);
  if (Number(expires) <= at || Number(issued) > at + 300 || Number(expires) - Number(issued) > ENVIRONMENT_TOKEN_TTL_S) return null;
  try {
    const pub = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    if (!createVerify("sha256").update(body).verify(pub, Buffer.from(sig, "hex"))) return null;
  } catch {
    return null;
  }
  return { host, issued: Number(issued), expires: Number(expires), proof: kind === `.${PROOF_KIND}`, steps: kind === `.${STEPS_KIND}`, ...(session ? { session } : {}) };
}

/** What a request's driver token is this environment's own driver for, or null: expired, another hub's, another host's, or no driver taken here. */
export function driverOf(token: string, env: Record<string, string | undefined> = process.env, now = Date.now()): DriverToken | null {
  const key = env.AFK_ENVIRONMENT_DRIVER_KEY?.trim();
  const host = env.AFK_ENVIRONMENT_HOST?.trim().toLowerCase();
  if (!key || !host) return null;
  const read = readEnvironmentToken(token, key, now);
  return read && read.host === host ? { host, proof: read.proof, steps: read.steps, ...(read.session ? { session: read.session } : {}) } : null;
}

/**
 * Whether this board is a pinned copy whose driver is an Admin of its
 * clients (AFK-4347, the Security standard's *Who is let in*): set by the
 * deploy alone, as afk's chart sets `AFK_ENVIRONMENT_COPY` for a `do-copy-`
 * environment, never by anything a request sends. Any other board's driver,
 * staging's hub's included, stays a Member, as afk-integration's did until
 * AFK-5519 retired it.
 */
export function driverIsCopyAdmin(env: Record<string, string | undefined> = process.env): boolean {
  return takesDriver(env) && env.AFK_ENVIRONMENT_COPY?.trim() === "1" && !isStagingHub(env);
}

/** Whether this board takes its Dos' driver at all. */
export function takesDriver(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.AFK_ENVIRONMENT_DRIVER_KEY?.trim() && env.AFK_ENVIRONMENT_HOST?.trim());
}

/** Whether this board is a staging hub (AFK-6584), whose driver is its deliverer's journey replays alone. */
export function isStagingHub(env: Record<string, string | undefined> = process.env): boolean {
  return env.AFK_ENVIRONMENT_STAGING?.trim() === "1";
}

/**
 * A Mac join code the hub that deployed this environment minted for it
 * (AFK-1683), so a branch's Mac agent in a VM joins a Do's own environment
 * with no person pressing Add a Mac… on a board nobody signs into:
 *
 *   afkenvmac1.<the environment's host>.<the new Mac's id>.<expiry>.<signature, hex>
 *
 * Signed with the same key as a driver token, under a prefix of its own the
 * signature covers, so neither is ever read as the other. It lasts an hour
 * and names one host, so a code for one environment is refused by every
 * other, and by any board that takes no driver. Single use is the join's, as
 * for the board's own codes: a Mac that has a row has joined.
 */
export const ENVIRONMENT_JOIN_PREFIX = "afkenvmac1.";
/** How long one lives: a code claiming longer is refused, whoever signed it. */
export const ENVIRONMENT_JOIN_TTL_S = 3600;

/** The host and Mac a hub-minted join code names, where the hub whose key this is signed it and it is unexpired; null otherwise. */
export function readEnvironmentJoinCode(code: string, key: string, now = Date.now()): { host: string; macId: string; expires: number } | null {
  const m = /^(afkenvmac1\.([a-z0-9.-]+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d+))\.([0-9a-f]+)$/.exec(code);
  if (!m) return null;
  const [, body, host, macId, expires, sig] = m;
  const at = Math.floor(now / 1000);
  if (Number(expires) <= at || Number(expires) - at > ENVIRONMENT_JOIN_TTL_S + 300) return null;
  try {
    const pub = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    if (!createVerify("sha256").update(body).verify(pub, Buffer.from(sig, "hex"))) return null;
  } catch {
    return null;
  }
  return { host, macId, expires: Number(expires) };
}

/** The Mac a hub-minted join code is for on this environment, or why it is refused; null where it isn't one, or this board takes no driver. */
export function environmentJoinOf(code: string, env: Record<string, string | undefined> = process.env, now = Date.now()): { macId: string } | { refused: string } | null {
  if (!code.startsWith(ENVIRONMENT_JOIN_PREFIX)) return null;
  // A staging hub takes its deliverer's driver for journey replays alone (AFK-6584): no Mac joins it by that hub's code.
  if (isStagingHub(env)) return { refused: "a staging hub takes no join code from the hub that delivers it" };
  const key = env.AFK_ENVIRONMENT_DRIVER_KEY?.trim();
  const host = env.AFK_ENVIRONMENT_HOST?.trim().toLowerCase();
  if (!key || !host) return { refused: "this board takes no join code from a hub" };
  const read = readEnvironmentJoinCode(code, key, now);
  if (!read) return { refused: "that join code is not this environment's hub's, or it has expired" };
  if (read.host !== host) return { refused: `that join code is for ${read.host}, not this environment` };
  return { macId: read.macId };
}

/**
 * A replay copy's seal (AFK-10787, the Security standard's *Staging,
 * promotion and rollback*): the hub's word that `copy_for_replay` vetted
 * this text (AFK-9597) for this staging board, so the board takes it from a
 * proof's steps only where it is that text:
 *
 *   afkcopy1.<staging host>.<issued>.<expiry>.<what>.<its sha256>.<signature, hex>
 *
 * `what` names what it seals (AFK-11905): `todo`, a todo's title, body and
 * criteria, or `standard`, afk's Verification standard, so neither is ever
 * taken as the other. Signed with the same key as a driver token, under a
 * prefix of its own the signature covers, so neither is ever read as the
 * other. It lives two hours, as a lease's token does, and names one host.
 */
export const REPLAY_COPY_PREFIX = "afkcopy1.";
/** How long one lives: a seal claiming longer is refused, whoever signed it. */
export const REPLAY_COPY_TTL_S = 2 * 3600;
/** What a seal names it seals: a todo's copy, afk's Verification standard, or an egress entry afk's own product lists (AFK-13476). */
export const SEALED_KINDS = ["todo", "standard", "egress"] as const;
export type SealedKind = (typeof SEALED_KINDS)[number];

/**
 * The most a proof's steps file in one todo with no seal, title, body and
 * criteria together (AFK-10787, on the Security lead's answer; the criteria
 * counted from AFK-11905): a proof's own fixture todo fits, and a copy of an
 * afk todo past a paragraph goes through `copy_for_replay` or not at all.
 */
export const UNSEALED_TODO_CHARS = 500;

/** The title a fixture product's copy of afk's Verification standard goes by, its one policy a copy carries (AFK-11905). */
export const STANDARD_COPY_TITLE = "Verification standard";

/** The digest a todo's seal names: of the title, the body and the criteria exactly as filed and as posted, each apart. */
export function replayCopyDigest(title: string, body: string, criteria = ""): string {
  return createHash("sha256").update(JSON.stringify(["todo", title, body, criteria])).digest("hex");
}

/** The digest a standard's seal names: of the Verification standard's text exactly as copied and as posted (AFK-11905). */
export function standardCopyDigest(content: string): string {
  return createHash("sha256").update(JSON.stringify(["standard", STANDARD_COPY_TITLE, content])).digest("hex");
}

/**
 * The digest an egress entry's seal names (AFK-13476): its host, port and
 * spec exactly as afk's own product lists them on the hub and as a proof's
 * steps post them to staging's board.
 */
export function egressEntryDigest(host: string, port: number, spec: AllowListSpec): string {
  return createHash("sha256").update(JSON.stringify(["egress", host, port, spec])).digest("hex");
}

/** The host, what it seals and the digest a seal names, where the hub whose key this is signed it and it is unexpired; null otherwise. */
export function readReplayCopySeal(seal: string, key: string, now = Date.now()): { host: string; what: SealedKind; sha256: string; expires: number } | null {
  const m = /^(afkcopy1\.([a-z0-9.-]+)\.(\d+)\.(\d+)\.(todo|standard|egress)\.([0-9a-f]{64}))\.([0-9a-f]+)$/.exec(seal);
  if (!m) return null;
  const [, body, host, issued, expires, what, sha256, sig] = m;
  const at = Math.floor(now / 1000);
  if (Number(expires) <= at || Number(issued) > at + 300 || Number(expires) - Number(issued) > REPLAY_COPY_TTL_S) return null;
  try {
    const pub = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    if (!createVerify("sha256").update(body).verify(pub, Buffer.from(sig, "hex"))) return null;
  } catch {
    return null;
  }
  return { host, what: what as SealedKind, sha256, expires: Number(expires) };
}

/** What each kind of seal is over, as a refusal names it. */
const SEALED_WORDS: Record<SealedKind, string> = { todo: "a todo's copy", standard: "afk's Verification standard", egress: "an egress entry" };

/** This board's host and the hub's key it reads seals with, where its deploy names both. */
function boardSealer(env: Record<string, string | undefined>): { key: string; host: string } | null {
  const key = env.AFK_ENVIRONMENT_DRIVER_KEY?.trim();
  const host = env.AFK_ENVIRONMENT_HOST?.trim().toLowerCase();
  return key && host ? { key, host } : null;
}

/**
 * Why `seal` isn't the hub's seal of `sealed.what` for this board's host over
 * the text whose digest is `sealed.sha256`, in words a refusal ends with;
 * null where it is.
 */
function sealRefusal(seal: unknown, sealed: { what: SealedKind; sha256: string }, env: Record<string, string | undefined>, now: number): string | null {
  if (typeof seal !== "string" || !seal.startsWith(REPLAY_COPY_PREFIX)) return "no seal";
  const board = boardSealer(env);
  const read = board ? readReplayCopySeal(seal, board.key, now) : null;
  if (!read) return "a seal that is not this board's hub's, or has expired";
  const wrong =
    read.host !== board!.host ? `a seal for ${read.host}, not this board`
    : read.what !== sealed.what ? `a seal over ${SEALED_WORDS[read.what]}, not this`
    : read.sha256 !== sealed.sha256 ? "a seal over other text than this"
    : null;
  return wrong;
}

/**
 * Why this board refuses a proof's steps a todo with this title, body and
 * criteria (AFK-10787, AFK-11905): past {@link UNSEALED_TODO_CHARS} of the
 * three together, or criteria at all, unless `seal` is the hub's seal of a
 * todo's copy for this board's host over exactly this text. Null where it
 * is taken.
 */
export function unsealedTodoRefusal(text: { title: string; body: string; acceptance?: string; seal?: unknown }, env: Record<string, string | undefined> = process.env, now = Date.now()): string | null {
  const criteria = text.acceptance ?? "";
  const length = text.title.trim().length + text.body.length + criteria.length;
  const unsealedAndShort = length <= UNSEALED_TODO_CHARS && text.seal === undefined;
  if (unsealedAndShort && criteria === "") return null;
  const refused = sealRefusal(text.seal, { what: "todo", sha256: replayCopyDigest(text.title, text.body, criteria) }, env, now);
  return refused
    ? `this todo is ${length} characters${criteria ? " with criteria" : ""} and ${refused}: a proof's steps file at most ${UNSEALED_TODO_CHARS} characters of title and body, and no criteria, in a todo of their own, and a copy of an afk todo only as copy_for_replay vetted it, with its seal`
    : null;
}

/**
 * Why this board refuses a proof's steps this egress entry (AFK-13476, on
 * Security standard amendment AFK-13486): unless `seal` is the hub's seal of
 * an egress entry for this board's host over exactly this host, port and
 * spec, which the hub gives only for an entry afk's own product lists with
 * no credential. Null where it is taken.
 */
export function unsealedEgressRefusal(entry: { host: string; port: number; spec: AllowListSpec; seal?: unknown }, env: Record<string, string | undefined> = process.env, now = Date.now()): string | null {
  const refused = sealRefusal(entry.seal, { what: "egress", sha256: egressEntryDigest(entry.host, entry.port, entry.spec) }, env, now);
  return refused ? `this entry has ${refused}: a proof's steps add an egress entry only as copy_for_replay sealed it from afk's own product's list` : null;
}

/**
 * Why this board refuses a proof's steps, or anyone, this text as a fixture
 * product's Verification standard (AFK-11905): unless `seal` is the hub's
 * seal of afk's standard for this board's host over exactly this text. Null
 * where it is taken.
 */
export function unsealedStandardRefusal(content: string, seal: unknown, env: Record<string, string | undefined> = process.env, now = Date.now()): string | null {
  const refused = sealRefusal(seal, { what: "standard", sha256: standardCopyDigest(content) }, env, now);
  return refused ? `this Verification standard has ${refused}: a fixture product takes only afk's own, as copy_for_replay vetted it, with its seal` : null;
}
