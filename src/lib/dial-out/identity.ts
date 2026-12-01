import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * How a machine that dials in proves it is this hub's (AFK-1095): a cell
 * (`cells/tokens.ts`) or a Mac (`mac-service/tokens.ts`).
 *
 * **Joining** starts with a *join token*: the new machine's id, an expiry an
 * hour out, and a signature. It is single-use (a machine that already has a
 * row has joined, which is the caller's to check) and short-lived. The
 * machine trades it once for its own *token*: the same id with a signature of
 * its own, `<kind>.<id>.<signature>`, which never expires.
 *
 * Both are signed with a key kept in one file per kind, made on first use, so
 * nothing about a token is stored. Forgetting a machine sets its row's
 * `forgotten_at`, which is what refuses its token: that is the caller's too.
 * It also writes the id to `<kind>.forgotten` beside the key (AFK-2540): a
 * row a board lost comes back at the machine's next hello, so a store
 * restored from elsewhere (the M5's board on the hub) would otherwise let a
 * forgotten machine back in. The key and its refusals live on one volume.
 */

const JOIN_TTL_MS = 60 * 60_000;

/**
 * Whether a machine whose token checks out is still joined, by its row: the
 * one rule every gate and hello reads (AFK-2540). A forgotten row refuses it.
 * A missing row lets it in, since that is a board that lost the row (a
 * re-seed, or a store restored from another board) and the machine's next
 * hello brings it back; a forget a restore undid is refused by `idOf`.
 */
export function stillJoined(row: { forgottenAt: string | null } | null | undefined): boolean {
  return !row?.forgottenAt;
}

export interface MachineTokens {
  /** A join token for a new machine, and the id it will join as. */
  mintJoin(now?: number): { token: string; id: string; expiresAt: string };
  /** The machine a join token is for, or why it is refused. */
  readJoin(token: string, now?: number): { id: string } | { refused: string };
  /** A joined machine's token. */
  token(id: string): string;
  /** The machine a token is signed for, or null: also null for one forgotten here. */
  idOf(token: string): string | null;
  /** Refuse a machine's token from now on, beside the key, whatever store this board runs on. */
  forget(id: string): void;
}

export interface MachineWords {
  /** Whose a join token is said not to be: "this afk's", "this hub's". */
  whose: string;
  /** What a join token is called: "join code", "join token". */
  join: string;
  /** Where a new one is made: "Add a Mac…". */
  makeWith: string;
}

const g = globalThis as unknown as { __afkMachineKeys?: Map<string, Buffer> };

function keyIn(file: string): Buffer {
  const keys = (g.__afkMachineKeys ??= new Map());
  const known = keys.get(file);
  if (known) return known;
  if (!existsSync(/*turbopackIgnore: true*/ file)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    } catch (e) {
      // Another process made it first: read theirs.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const key = Buffer.from(readFileSync(/*turbopackIgnore: true*/ file, "utf8").trim(), "base64url");
  keys.set(file, key);
  return key;
}

const gf = globalThis as unknown as { __afkMachineForgotten?: Map<string, { stamp: string; ids: Set<string> }> };

/** The ids forgotten in this file, read again only when it changes: every agent's poll asks. */
function forgottenIn(file: string): Set<string> {
  const held = (gf.__afkMachineForgotten ??= new Map());
  let stamp: string;
  try {
    const st = statSync(/*turbopackIgnore: true*/ file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    return new Set();
  }
  const known = held.get(file);
  if (known && known.stamp === stamp) return known.ids;
  const ids = new Set(readFileSync(/*turbopackIgnore: true*/ file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean));
  held.set(file, { stamp, ids });
  return ids;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The tokens of one kind of machine: `kind` prefixes its tokens
 * (`afkmac`, `afkcell`), `keyFile` holds its signing key, and `joinPrefix`
 * prefixes its join tokens, or nothing where they have none (a Mac's join
 * code).
 */
export function machineTokens(kind: string, keyFile: string, joinPrefix: string | null, words: MachineWords): MachineTokens {
  const sign = (what: string) => createHmac("sha256", keyIn(keyFile)).update(what).digest("base64url");
  const lead = joinPrefix ? `${joinPrefix}.` : "";
  const forgottenFile = path.join(/*turbopackIgnore: true*/ path.dirname(keyFile), `${kind}.forgotten`);
  return {
    mintJoin(now = Date.now()) {
      const id = randomUUID();
      const expires = now + JOIN_TTL_MS;
      return { token: `${lead}${id}.${expires}.${sign(`join:${id}:${expires}`)}`, id, expiresAt: new Date(expires).toISOString() };
    },
    readJoin(token, now = Date.now()) {
      const parts = token.trim().split(".");
      const [id, expires, sig] = joinPrefix ? (parts[0] === joinPrefix ? parts.slice(1) : []) : parts;
      if (!id || !expires || !sig || !same(sig, sign(`join:${id}:${expires}`))) return { refused: `that ${words.join} is not ${words.whose}` };
      if (Number(expires) < now) return { refused: `that ${words.join} has expired: make a new one with ${words.makeWith}` };
      return { id };
    },
    token: (id) => `${kind}.${id}.${sign(`token:${id}`)}`,
    idOf(token) {
      const parts = token.trim().split(".");
      if (parts.length !== 3 || parts[0] !== kind) return null;
      if (!same(parts[2], sign(`token:${parts[1]}`))) return null;
      return forgottenIn(forgottenFile).has(parts[1]) ? null : parts[1];
    },
    forget(id) {
      if (forgottenIn(forgottenFile).has(id)) return;
      mkdirSync(path.dirname(forgottenFile), { recursive: true, mode: 0o700 });
      appendFileSync(forgottenFile, `${id}\n`, { mode: 0o600 });
    },
  };
}
