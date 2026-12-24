import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ClockSpec } from "../clock";
import { log } from "../log";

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
 *
 * On a hub that volume is the replicas' shared one, whose first calls at a
 * new leader can wait seconds (AFK-15076). So a server reads both through
 * `node:fs/promises` before it leads (`load`, from `instrumentation.ts`) and
 * a token check answers from what it holds. The refusals are read again,
 * awaited, as it takes over and every `FORGOTTEN_EVERY_MS` on a clock, so a
 * forget the other replica wrote is refused within that and one read; one
 * written here is refused at once. Only a process that never loaded (a
 * script, a test) reads them synchronously, at first use.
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
  forget(id: string): Promise<void>;
  /** Read the key, made where missing, and the refusals beside it, off the thread, to answer from from then on. */
  load(): Promise<void>;
}

export interface MachineWords {
  /** Whose a join token is said not to be: "this afk's", "this hub's". */
  whose: string;
  /** What a join token is called: "join code", "join token". */
  join: string;
  /** Where a new one is made: "Add a Mac…". */
  makeWith: string;
}

/** The ids refused in one `.forgotten` file: read by `load` and its clock (`loaded`), or at first use in a process that never loaded. */
interface Forgotten {
  stamp: string;
  ids: Set<string>;
  loaded: boolean;
  /** Whether the last read failed, so a clock's run of failures logs once. */
  failing?: true;
}

const g = globalThis as unknown as { __afkMachineKeys?: Map<string, Buffer>; __afkMachineForgotten?: Map<string, Forgotten> };

/** How often a server reads the refusals again: the bound on refusing a forget the other replica wrote. */
export const FORGOTTEN_EVERY_MS = 10_000;

/** The key {@link loadKey} kept, or, in a process that never loaded it, read or made here. */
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

/** The key at `file`, made where missing, read through `node:fs/promises` and kept for {@link keyIn}. */
async function loadKey(file: string): Promise<void> {
  const keys = (g.__afkMachineKeys ??= new Map());
  if (keys.has(file)) return;
  let text = await readFile(/*turbopackIgnore: true*/ file, "utf8").catch(noneWhereMissing);
  if (text === null) {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // Another process made it first: read theirs.
    await writeFile(file, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" }).catch(keptWhereThere);
    text = await readFile(/*turbopackIgnore: true*/ file, "utf8");
  }
  keys.set(file, Buffer.from(text.trim(), "base64url"));
}

/** null for a file not there, and any other failure thrown on. */
function noneWhereMissing(e: NodeJS.ErrnoException): null {
  if (e.code === "ENOENT") return null;
  throw e;
}

/** Nothing for a file another writer made first (`wx`), and any other failure thrown on. */
function keptWhereThere(e: NodeJS.ErrnoException): void {
  if (e.code !== "EEXIST") throw e;
}

const idsOf = (text: string) => new Set(text.split("\n").map((l) => l.trim()).filter(Boolean));

/** The ids forgotten in this file: what a load holds, or, in a process that never loaded it, read again whenever it changes. */
function forgottenIn(file: string): Set<string> {
  const held = (g.__afkMachineForgotten ??= new Map());
  const known = held.get(file);
  if (known?.loaded) return known.ids;
  let stamp: string;
  try {
    const st = statSync(/*turbopackIgnore: true*/ file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    return new Set();
  }
  if (known && known.stamp === stamp) return known.ids;
  const ids = idsOf(readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  held.set(file, { stamp, ids, loaded: false });
  return ids;
}

/**
 * Read one file's refusals through `node:fs/promises`, and hold them, where
 * the file changed and nothing replaced what is held meanwhile (a forget
 * here). Missing, it refuses nothing; any other failure throws, keeping the
 * set held before.
 */
async function readForgotten(file: string): Promise<void> {
  const held = (g.__afkMachineForgotten ??= new Map());
  const before = held.get(file);
  const st = await stat(/*turbopackIgnore: true*/ file).catch(noneWhereMissing);
  const stamp = st ? `${st.mtimeMs}:${st.size}` : "none";
  if (before?.loaded && before.stamp === stamp) {
    delete before.failing;
    return;
  }
  const text = st ? await readFile(/*turbopackIgnore: true*/ file, "utf8").catch(noneWhereMissing) : null;
  if (held.get(file) !== before) return;
  held.set(file, { stamp, ids: idsOf(text ?? ""), loaded: true });
}

/** Read every loaded file's refusals again: as a server takes over, and on {@link forgottenClock}. Never throws. */
export async function refreshForgotten(): Promise<void> {
  const held = g.__afkMachineForgotten;
  if (!held) return;
  for (const [file, entry] of [...held]) {
    if (!entry.loaded) continue;
    await readForgotten(file).catch((e) => {
      if (!entry.failing) log.error("machine-tokens", `${path.basename(file)} could not be read again, so its last refusals hold`, e);
      entry.failing = true;
    });
  }
}

/** The refusals read again, so one another replica wrote is refused within this and one read. */
export const forgottenClock: ClockSpec = {
  name: "machine refusals read",
  everyMs: FORGOTTEN_EVERY_MS,
  first: FORGOTTEN_EVERY_MS,
  tick: () => refreshForgotten(),
};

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
    async forget(id) {
      if (forgottenIn(forgottenFile).has(id)) return;
      await mkdir(path.dirname(forgottenFile), { recursive: true, mode: 0o700 });
      await appendFile(forgottenFile, `${id}\n`, { mode: 0o600 });
      // Refused here at once; a clock's read of the file (a new stamp) holds it from then on.
      const held = (g.__afkMachineForgotten ??= new Map());
      const known = held.get(forgottenFile);
      if (known?.loaded) held.set(forgottenFile, { stamp: "forgot", ids: new Set([...known.ids, id]), loaded: true });
    },
    async load() {
      await Promise.all([loadKey(keyFile), readForgotten(forgottenFile)]);
    },
  };
}
