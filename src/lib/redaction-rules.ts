import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readAccountSecret } from "./account-token";
import { listAccounts } from "./store/bound/accounts";
import { listAllCredentials } from "./store/bound/credentials";
import { listDeliveryTargets } from "./store/bound/deliveries";
import { listProducts } from "./store/bound/products";
import { readDeliverySecret } from "./delivery/secrets";
import { afkOwnSecrets, isOpenBaoRef, kvList, kvRead, openBaoConfig, REF_PREFIX, serverLogin } from "./openbao";
import { makeRules, secretsInFile, type ExactSecret, type Rules } from "./redaction";
import { SECRETS_DIR } from "./repo-path";
import { log } from "./log";

/**
 * The rules a read of history applies (AFK-994): the patterns, and exact
 * matches against the secrets afk's server already reads. Settled with
 * AFK-870 on 14 Oct 2026: what it already reads, and no more.
 *
 * - every Claude account's secret;
 * - afk's own secrets, held in memory from OpenBao (`afkOwnSecrets`) or in
 *   files under `SECRETS_DIR`, which is where a delivery secret held as a
 *   file is too;
 * - every client's delivery secret in OpenBao, where the server's policy
 *   lists `delivery/<scope>/clients/*` (board.py's; an OpenBao not yet
 *   configured with it refuses, said once), and every other a target names,
 *   in OpenBao or as a file (the tier's fixture targets);
 * - a connection's key held as a file under `SECRETS_DIR`, but not a GitHub
 *   connection's record, which holds only where it reaches (`NOT_A_KEY`,
 *   AFK-8220);
 * - afk's GitHub App's key and client secret, but not its slug, name or the
 *   rest GitHub shows anyone (`APP_PUBLIC`, AFK-12364);
 * - each product's or client's credential still held as a file.
 *
 * Not a product's credential in OpenBao: the server writes those and never
 * reads them back, and reading them here would widen what the hub holds for
 * little. The runner takes them out as each event is written, since it was
 * handed them, and the patterns catch most of the rest.
 *
 * Gathered at most once a minute, on a read; a credential pasted since is
 * in the next gathering, and its version moves with it, which is what makes
 * a fold kept under the old rules be folded again (`fold-cache.ts`).
 */

const FRESH_MS = 60_000;

const g = globalThis as typeof globalThis & {
  __afkRedactionRules?: { rules: Rules; at: number; gathering: Promise<Rules> | null };
  /** OpenBao refused the list once: said then, not at every gathering. */
  __afkRedactionListRefused?: boolean;
};

/** The rules as they are now, gathered again where the last are a minute old. */
export function currentRules(now = Date.now()): Promise<Rules> {
  const held = g.__afkRedactionRules;
  if (held && now - held.at < FRESH_MS) return Promise.resolve(held.rules);
  if (held?.gathering) return held.gathering;
  const gathering = gatherSecrets()
    .then((exact) => {
      const rules = makeRules(exact);
      g.__afkRedactionRules = { rules, at: Date.now(), gathering: null };
      return rules;
    })
    .catch((e) => {
      log.error("redaction-rules", `redaction's secrets could not be gathered: ${(e as Error).message}`);
      const rules = held?.rules ?? makeRules([]);
      g.__afkRedactionRules = { rules, at: Date.now() - FRESH_MS / 2, gathering: null };
      return rules;
    });
  g.__afkRedactionRules = { rules: held?.rules ?? makeRules([]), at: held?.at ?? 0, gathering };
  return gathering;
}

/** The last rules gathered, for a caller that cannot wait: the live relay. Patterns alone before the first. */
export function rulesNow(): Rules {
  const held = g.__afkRedactionRules;
  if (!held || Date.now() - held.at >= FRESH_MS) void currentRules();
  return g.__afkRedactionRules?.rules ?? makeRules([]);
}

/** Forget the rules, so the next read gathers them: a test, or a change that should be seen at once. */
export function forgetRules(): void {
  delete g.__afkRedactionRules;
}

async function gatherSecrets(): Promise<ExactSecret[]> {
  const out: ExactSecret[] = [];
  for (const account of await listAccounts()) {
    try {
      for (const value of Object.values(readAccountSecret(account))) {
        for (const s of secretsIn(value)) out.push([s, `${account.name}'s Claude credential`]);
      }
    } catch {
      // Unreadable is a broken account, which its own row says; nothing here to take out.
    }
  }
  out.push(...(await afkOwnExact()));
  for (const credential of await listAllCredentials()) {
    if (isOpenBaoRef(credential.filePath)) continue;
    const content = await readSmall(credential.filePath);
    if (content) for (const s of secretsInFile(content)) out.push([s, `credential ${credential.envVar}`]);
  }
  for (const data of await clientDeliverySecrets().catch((e) => {
    if (!g.__afkRedactionListRefused) log.error("redaction-rules", `redaction could not list delivery secrets: ${(e as Error).message}`);
    g.__afkRedactionListRefused = true;
    return [];
  })) {
    for (const value of Object.values(data)) for (const s of secretsIn(value)) out.push([s, "delivery secret"]);
  }
  const refs = new Set<string>();
  for (const product of await listProducts()) {
    for (const target of await listDeliveryTargets(product.id)) collectRefs(target.spec, refs);
  }
  for (const ref of refs) {
    try {
      for (const value of Object.values(await readDeliverySecret(ref))) {
        for (const s of secretsIn(value)) out.push([s, "delivery secret"]);
      }
    } catch {
      // A target naming a secret not written yet: its delivery says so.
    }
  }
  return out;
}

/** afk's own secrets, in memory from OpenBao and as files under `SECRETS_DIR`, as exact matches. */
async function afkOwnExact(): Promise<ExactSecret[]> {
  return [...afkOwnHeldExact(), ...(await afkOwnFilesExact())];
}

function afkOwnHeldExact(): ExactSecret[] {
  const out: ExactSecret[] = [];
  for (const [kvPath, data] of afkOwnSecrets()) {
    for (const [field, value] of Object.entries(data)) {
      const text = kvPath === APP_KV_PATH && field === "json" ? appKeyFieldsOf(value) : value;
      for (const s of secretsIn(text)) out.push([s, `afk secret ${path.basename(kvPath)}`]);
    }
  }
  return out;
}

async function afkOwnFilesExact(): Promise<ExactSecret[]> {
  const out: ExactSecret[] = [];
  for (const file of await filesUnder(SECRETS_DIR)) {
    const content = await readSmall(file);
    const text = content && fileKeyFieldsOf(file, content);
    if (text) for (const s of secretsInFile(text)) out.push([s, `afk secret ${path.basename(file)}`]);
  }
  return out;
}

/** What of a file under `SECRETS_DIR` makes rules: a connection's or the App's record without what isn't a key, any other whole. */
function fileKeyFieldsOf(file: string, content: string): string {
  if (isConnection(file)) return keyFieldsOf(content);
  return file === APP_FILE ? appKeyFieldsOf(content) : content;
}

/** Every client's delivery secret, where this afk is on OpenBao. */
async function clientDeliverySecrets(): Promise<Record<string, string>[]> {
  const config = openBaoConfig();
  if (!config) return [];
  const token = await serverLogin(config);
  const out: Record<string, string>[] = [];
  const walk = async (folder: string, depth: number) => {
    for (const key of await kvList(token, "delivery", folder, config)) {
      if (key.endsWith("/")) {
        if (depth > 0) await walk(folder + key, depth - 1);
      } else {
        const data = await kvRead(token, "delivery", folder + key, config);
        if (data) out.push(data);
      }
    }
  };
  await walk(`${config.scope}/clients/`, 3);
  return out;
}

/**
 * A field of a secret, as exact matches: itself where it reads as a token (one
 * word, sixteen characters or more), and otherwise its long runs, as a file's
 * are read. A field beside the secret (a Region, a config's feature flag) is
 * neither, and is left to read as itself.
 */
function secretsIn(value: string): string[] {
  const v = value.trim();
  return v.length >= 16 && !/\s/.test(v) ? [v] : secretsInFile(v).filter((s) => s !== v);
}

/**
 * Every delivery secret a target's spec names, wherever in it: a reference
 * into OpenBao (a client's are read by the listing), or an absolute path,
 * which in a spec is only ever a secret held as a file.
 */
function collectRefs(value: unknown, refs: Set<string>) {
  if (typeof value === "string") {
    if (value.startsWith(`${REF_PREFIX}delivery/`) ? !value.includes("/clients/") : path.isAbsolute(value)) refs.add(value);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectRefs(v, refs);
  }
}

/** Where a connection's credential is held as a file, where it is one (`connectionCredentialRef`). */
const CONNECTIONS_DIR = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "connections");

/**
 * A GitHub connection's whole record (`stored` in `connections/github.ts`):
 * the installation, owner and repos it reaches, no key. A record held as a
 * file with these fields and no others makes no rule, so a repo's name stays
 * legible (AFK-8220). Any other record is read whole, so a pasted key's own
 * field of the same name is still taken.
 */
const NOT_A_KEY: ReadonlySet<string> = new Set(["installationId", "owner", "repos"]);

function isConnection(file: string): boolean {
  return !path.relative(CONNECTIONS_DIR, file).startsWith("..");
}

/** A connection's record held as a file: nothing where it is a GitHub binding, and otherwise the whole of it. */
function keyFieldsOf(content: string): string {
  let record: unknown;
  try {
    record = JSON.parse(content);
  } catch {
    return content;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return content;
  const fields = Object.keys(record);
  return fields.length > 0 && fields.every((k) => NOT_A_KEY.has(k)) ? "" : content;
}

/** Where afk's GitHub App is held: `GITHUB_APP_PATH` as a file, `GITHUB_APP_REF`'s `json` in OpenBao (`git-of-record.ts`). */
const APP_FILE = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "github-app.json");
const APP_KV_PATH = "afk/app/github";

/**
 * The fields of the App's record (`GitHubAppSecret`) GitHub shows anyone: its
 * slug names it on every landing pushed through it (AFK-12364). Every other
 * field still makes a rule, the key and client secret and any added later.
 */
const APP_PUBLIC: ReadonlySet<string> = new Set(["appId", "slug", "name", "htmlUrl", "clientId", "owner", "createdAt"]);

/** The App's record with its public fields left out, a line a field; read whole where it isn't a record. */
function appKeyFieldsOf(content: string): string {
  let record: unknown;
  try {
    record = JSON.parse(content);
  } catch {
    return content;
  }
  if (!isRecord(record)) return content;
  return Object.entries(record)
    .filter(([k, v]) => !APP_PUBLIC.has(k) && v != null)
    .map(([, v]) => (typeof v === "string" ? v : JSON.stringify(v)))
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Every file under `dir`, at any depth (AFK-8985): a secret nested deeper is
 * a secret all the same. A directory met again, through a link, is read once.
 * Read through `fs/promises`, one entry at a time, so a slow volume (a new
 * leader's freshly attached one) parks the walk and leaves the thread free
 * (AFK-13621).
 */
async function filesUnder(dir: string, seen = new Set<string>()): Promise<string[]> {
  let names: string[];
  try {
    const real = await realpath(/*turbopackIgnore: true*/ dir);
    if (seen.has(real)) return [];
    seen.add(real);
    names = await readdir(/*turbopackIgnore: true*/ dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const file = path.join(/*turbopackIgnore: true*/ dir, name);
    try {
      const entry = await stat(/*turbopackIgnore: true*/ file);
      if (entry.isDirectory()) out.push(...(await filesUnder(file, seen)));
      else if (entry.isFile()) out.push(file);
    } catch {}
  }
  return out;
}

/**
 * The most of a secret file redaction reads: what a session's file is held
 * to at write (`SESSION_FILE_MAX_BYTES` in `session-files.ts`), since a
 * kubeconfig is a few KB and a credential at most 256 KB.
 * Each of its long runs becomes a term of one expression every read of
 * history applies, so a larger file, put there another way, would slow every
 * read; it is named in the hub's log instead, once for each size it has
 * (AFK-8985), and what it holds is not taken out.
 */
export const SECRET_FILE_MAX_BYTES = 256 * 1024;

/** The files past `SECRET_FILE_MAX_BYTES` already in the hub's log, by path and size. */
const unreadSaid = new Set<string>();

async function readSmall(file: string): Promise<string | null> {
  try {
    const { size } = await stat(/*turbopackIgnore: true*/ file);
    if (size > SECRET_FILE_MAX_BYTES) {
      const key = `${file}\0${size}`;
      if (!unreadSaid.has(key)) {
        unreadSaid.add(key);
        log.warn("redaction-rules", `${file} (${size} bytes) is past ${SECRET_FILE_MAX_BYTES} bytes, so redaction didn't read it: what it holds isn't taken out of transcripts or exports`);
      }
      return null;
    }
    return await readFile(/*turbopackIgnore: true*/ file, "utf8");
  } catch {
    return null;
  }
}
