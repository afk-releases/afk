import type { ClockSpec } from "./clock";
import { ensureIssuerKey, keyFile as issuerKeyFile } from "./account-issuer";
import { readAccountSecret } from "./account-token";
import { isScriptedProvider } from "./domain/clients";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { listAccounts, setAccountTokenPath } from "./store/bound/accounts";
import { listAllCredentials, setCredentialPath } from "./store/bound/credentials";
import { listAllConnections, repointConnectionCredential } from "./store/bound/connections";
import { listAllDeliveryTargets, putDeliveryTarget } from "./store/bound/deliveries";
import { listClients } from "./store/bound/clients";
import { listAllDeclaredTools, putDeclaredTool } from "./store/bound/tools";
import { FIXTURE_WRITER_PATH, FIXTURE_WRITER_REF } from "./connections/github-fixture-writer";
import { READER_APP_PATH, READER_APP_REF } from "./connections/github-reader";
import { VERCEL_INTEGRATION_PATH, VERCEL_INTEGRATION_REF } from "./connections/vercel-integration";
import { connectionCredentialRef, writeConnectionCredential } from "./connections/credential";
import { deliverySecretRef, readDeliverySecret, writeDeliverySecret } from "./delivery/secrets";
import { getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { credentialCopies, refTag } from "./credential-files";
import { GITHUB_APP_PATH, GITHUB_APP_REF } from "./git-of-record";
import {
  afkOwnSecret,
  credentialRef,
  holdsAfkOwn,
  isOpenBaoRef,
  kvWrite,
  openBaoConfig,
  serverLogin,
  startAfkOwnSecrets,
  workingPath,
  writeAfkOwn,
  type OpenBaoConfig,
} from "./openbao";
import { placeOlder, recordMoved, type Candidates, type MovedNow } from "./moved-files";
import { fieldsOf, type MovedTo } from "./moved-read-back";
import { removeLeftAside } from "./remove-tree";
import { repoDirName, SECRETS_DIR, SESSION_SECRETS_ROOT } from "./repo-path";
import { liveSessions } from "./live-sessions";
import { endSessionSecrets, renewSessionToken, sessionsWithSecrets } from "./session-secrets";
import { log } from "./log";

/**
 * What an afk on OpenBao does at boot and after (AFK-643):
 *
 * - **Loads afk's own secrets** into memory, retrying while OpenBao is
 *   sealed, without holding the boot up: the board serves meanwhile, and a
 *   spawn waits (`afkOwnReady`).
 * - **Moves in what is still in files**, once each. On the real board:
 *   afk's own files (the Apps' keys, the Vercel integration, the issuer's
 *   key, the SIEM's and the metrics' credentials), accounts' tokens,
 *   connections' credentials and clients' delivery secrets, as a board kept
 *   in files has them once it becomes the real board (AFK-10249); anywhere,
 *   every credential whose row still names a file. Each row and declaration
 *   is repointed at its reference. The files are left where they are:
 *   deleting them is the user's, as afk's Ops policy keeps deleting
 *   production state, and `openbao-moved.json` names them, with where each
 *   went, for Settings to list and an Admin to delete (`moved-files.ts`,
 *   AFK-10955).
 * - **Every hour, renews each session's token**, and ends the secrets of a
 *   session that is over: one no longer live whose todo is closed, or one
 *   on no todo that is no longer live. A resting Do's todo is open, so its
 *   directory waits for its revive. That is `sessionSecretsClock`.
 */
export function startOpenBao(): void {
  const config = openBaoConfig();
  if (!config) return;
  log.info("openbao-boot", `on OpenBao at ${config.addr}, scope ${config.scope}`);
  void (async () => {
    await startAfkOwnSecrets(config);
    // What is still in files first, so a key a files board made moves in rather than being made again.
    await moveFilesIn(config);
    // Its signing key, made once (AFK-1073), so a classifier's mint never waits.
    await ensureIssuerKey().catch((e) => log.error("openbao-boot", "afk's issuer key could not be made", e));
  })().catch((e) => log.error("openbao-boot", "moving secrets into OpenBao did not finish", e));
}

/** Sessions' secrets on OpenBao: a minute after boot, then hourly. */
export const sessionSecretsClock: ClockSpec = {
  name: "session secrets sweep",
  everyMs: 60 * 60_000,
  first: 60_000,
  enabled: () => openBaoConfig() !== null,
  tick: () => sweepSessionSecrets(),
};

/** Whether a path is there, read off the server's thread. */
async function exists(file: string): Promise<boolean> {
  return await access(/*turbopackIgnore: true*/ file).then(
    () => true,
    () => false,
  );
}

/** The `.json` files in a directory, by name without it, read off the server's thread; none where it isn't there. */
async function jsonFiles(dir: string): Promise<string[]> {
  const names = await readdir(/*turbopackIgnore: true*/ dir).catch(() => [] as string[]);
  return names.filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length));
}

/**
 * afk's own secrets a files board keeps as a file under its secrets
 * directory, each beside the path its reader takes in afk/ on OpenBao, and
 * the field the file's content goes in (AFK-10249). Every reader of these
 * looks only in OpenBao once this instance holds afk's own there, so a board
 * that turns into the real board, as the local sample does, keeps them only
 * by this move. A sink's and the collector's credentials are one file each
 * (`siem-export.ts`), a handful on any board.
 */
async function ownFiles(): Promise<{ file: string; kvPath: string; field: "json" | "pem" | null }[]> {
  const folders = await Promise.all(
    (["siem", "metrics"] as const).map(async (folder) => {
      const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, folder);
      return (await jsonFiles(dir)).map((name) => ({ file: path.join(/*turbopackIgnore: true*/ dir, `${name}.json`), kvPath: `${folder}/${name}`, field: null }));
    }),
  );
  return [
    { file: GITHUB_APP_PATH, kvPath: GITHUB_APP_REF.slice("openbao:afk/".length), field: "json" as const },
    { file: READER_APP_PATH, kvPath: READER_APP_REF.slice("openbao:afk/".length), field: "json" as const },
    { file: FIXTURE_WRITER_PATH, kvPath: FIXTURE_WRITER_REF.slice("openbao:afk/".length), field: "json" as const },
    { file: VERCEL_INTEGRATION_PATH, kvPath: VERCEL_INTEGRATION_REF.slice("openbao:afk/".length), field: "json" as const },
    { file: issuerKeyFile(), kvPath: "issuer/signing", field: "pem" as const },
    ...folders.flat(),
  ];
}

/** A file's secret is whole in a JSON object's string fields, or is the file's text as `value`. */
async function fileFields(file: string): Promise<Record<string, string>> {
  return fieldsOf(await readFile(/*turbopackIgnore: true*/ file, "utf8"), "fields");
}

/** Whether a declaration names `from` anywhere as a whole value, and the declaration with each such value made `to`. */
function renamed<T>(spec: T, from: string, to: string): { spec: T; changed: boolean } {
  let changed = false;
  const walk = (v: unknown): unknown => {
    if (v === from) return (changed = true), to;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const next = walk(spec) as T;
  return { spec: next, changed };
}

/** One secret's move, to where `to` names in OpenBao: "moved" this time, "held" where OpenBao already held it, false where there was nothing to move. */
type Each = (file: string, what: string, to: () => MovedTo, move: () => Promise<"moved" | "held" | false>) => Promise<void>;

/**
 * Move each secret still held in a file into OpenBao and repoint what names
 * it. Idempotent, and each secret on its own: one that fails is logged and
 * the rest still move. Every file is read off the server's thread. The files
 * stay where they are; `openbao-moved.json` names them (AFK-10249), with
 * where each went, so an Admin's press reads it back before deleting the
 * file (AFK-10955).
 */
export async function moveFilesIn(config: OpenBaoConfig): Promise<void> {
  const moved: MovedNow[] = [];
  const failed: string[] = [];
  const each: Each = async (file, what, to, move) => {
    try {
      const done = await move();
      if (done) moved.push({ file, what, to: to(), fresh: done === "moved" });
      if (done === "moved") log.info("openbao-boot", `${what} moved into OpenBao (its file stays at ${file})`);
    } catch (e) {
      failed.push(file);
      log.error("openbao-boot", `${what} could not be moved into OpenBao, and stays in ${file}`, e);
    }
  };
  if (holdsAfkOwn(config)) {
    // afk's own first, since their readers look only in OpenBao from this boot.
    await moveOwnFiles(each, config);
    await moveAccounts(each, config);
    await moveConnections(each);
    await moveDeliverySecrets(each);
  }
  await moveCredentials(each, config);
  // A file an older record named alone, whose row an earlier boot repointed, so no loop above passes it.
  moved.push(...(await placeOlder(await olderPlaces(config))));
  await recordMoved(moved, failed);
}

/** afk's own files under its secrets directory, and the issuer's key, each to afk/ under its own path. */
async function moveOwnFiles(each: Each, config: OpenBaoConfig): Promise<void> {
  for (const own of await ownFiles()) {
    if (!(await exists(own.file))) continue;
    await each(own.file, `afk's own ${own.kvPath}`, () => ({ mount: "afk", kvPath: own.kvPath, reads: own.field ? { field: own.field } : "fields" }), async () => {
      if (afkOwnSecret(`openbao:afk/${own.kvPath}`, config)) return "held";
      const data = own.field ? { [own.field]: await readFile(/*turbopackIgnore: true*/ own.file, "utf8") } : await fileFields(own.file);
      await writeAfkOwn(own.kvPath, data, config);
      return "moved";
    });
  }
}

/** Each account's token held as a file, to afk/accounts/<its file's name>, repointing the account. */
async function moveAccounts(each: Each, config: OpenBaoConfig): Promise<void> {
  for (const account of await listAccounts()) {
    // A scripted account (AFK-1369) holds nothing to move.
    if (isScriptedProvider(account.provider) || isOpenBaoRef(account.tokenPath) || !(await exists(account.tokenPath))) continue;
    const slug = path.basename(account.tokenPath).replace(/\.token$/, "");
    await each(account.tokenPath, `${account.name}'s credential`, () => ({ mount: "afk", kvPath: `accounts/${slug}`, reads: "account" }), async () => {
      // Read as a spawn reads it: a subscription's bare token, another provider's JSON fields (AFK-839).
      let secret: Record<string, string>;
      try {
        secret = readAccountSecret(account);
      } catch {
        return false;
      }
      await setAccountTokenPath(account.id, await writeAfkOwn(`accounts/${slug}`, secret, config));
      return "moved";
    });
  }
}

/** Each connection's credential held as a file, to afk/connections/<client>/<id>, repointing its row. */
async function moveConnections(each: Each): Promise<void> {
  for (const connection of await listAllConnections()) {
    const from = connection.credentialRef;
    if (isOpenBaoRef(from) || !path.isAbsolute(from) || !(await exists(from))) continue;
    const to = () => ({ mount: "afk", kvPath: connectionCredentialRef(connection.clientId, connection.id).slice("openbao:afk/".length), reads: "fields" as const });
    await each(from, `connection ${connection.id}'s credential`, to, async () => {
      // Where connections/credential.ts keeps a connection's key on OpenBao, by its own checks of the ids.
      await repointConnectionCredential(connection.id, from, await writeConnectionCredential(connection.clientId, connection.id, await fileFields(from)));
      return "moved";
    });
  }
}

/** Every credential whose row still names a file, to each of its jobs' working copies, repointing the row. */
async function moveCredentials(each: Each, config: OpenBaoConfig): Promise<void> {
  for (const credential of await listAllCredentials()) {
    if (isOpenBaoRef(credential.filePath) || !(await exists(credential.filePath))) continue;
    const owner = credential.productId ? { productId: credential.productId } : { clientId: credential.clientId! };
    const first = () => ({ mount: "working", kvPath: workingPath(config.scope, owner, credentialCopies(credential)[0], credential.envVar), reads: { field: "value" } });
    await each(credential.filePath, `credential ${credential.envVar} (${credential.id})`, first, async () => {
      const content = await readFile(/*turbopackIgnore: true*/ credential.filePath, "utf8");
      const token = await serverLogin(config);
      for (const copy of credentialCopies(credential)) {
        await kvWrite(token, "working", workingPath(config.scope, owner, copy, credential.envVar), { value: content }, config);
      }
      await setCredentialPath(credential.id, credentialRef(config.scope, owner, credential.envVar, refTag()));
      return "moved";
    });
  }
}

/**
 * Where a file an older record named alone may have gone (AFK-10955), by
 * the rows an earlier boot repointed at OpenBao: an account's token by its
 * file's name (`accounts/<name>`), a connection's credential by its file's
 * name (`<id>.json`), and a credential by its variable, as
 * `writeNewCredential` names its file (`<var>`, `<var>-2`). The read-back
 * picks among them, so a wrong guess is only a file left undeletable.
 */
async function olderPlaces(config: OpenBaoConfig): Promise<Candidates> {
  const [accounts, connections, credentials] = await Promise.all([listAccounts(), listAllConnections(), listAllCredentials()]);
  return (file) => {
    const name = path.basename(file);
    const slug = name.replace(/\.token$/, "");
    const fromAccounts = accounts
      .filter((a) => a.tokenPath === `openbao:afk/accounts/${slug}`)
      .map((a) => ({ what: `${a.name}'s credential`, to: { mount: "afk", kvPath: `accounts/${slug}`, reads: "account" as const } }));
    const fromConnections = connections
      .filter((c) => name === `${c.id}.json` && isOpenBaoRef(c.credentialRef))
      .map((c) => ({ what: `connection ${c.id}'s credential`, to: { mount: "afk", kvPath: c.credentialRef.slice("openbao:afk/".length), reads: "fields" as const } }));
    const variable = name.replace(/-\d+$/, "");
    const fromCredentials = credentials
      .filter((c) => isOpenBaoRef(c.filePath) && repoDirName(c.envVar) === repoDirName(variable) && credentialCopies(c).length > 0)
      .map((c) => {
        const owner = c.productId ? { productId: c.productId } : { clientId: c.clientId! };
        return { what: `credential ${c.envVar} (${c.id})`, to: { mount: "working", kvPath: workingPath(config.scope, owner, credentialCopies(c)[0], c.envVar), reads: { field: "value" } } };
      });
    return [...fromAccounts, ...fromConnections, ...fromCredentials];
  };
}

/**
 * A client's delivery secrets held as files (`delivery/<client>/<name>.json`
 * under afk's secrets directory), each written where `deliverySecretRef`
 * finds it by name on OpenBao, and every target's and declared tool's
 * declaration that named the file repointed at it. One OpenBao already
 * holds with another value is left, file and all, since which is right is a
 * person's call. The declarations are read once, and each write updates the
 * copy in hand. A file's `what` names its client by name, and by id only
 * where no client has that id.
 */
async function moveDeliverySecrets(each: Each): Promise<void> {
  const root = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "delivery");
  const clients = await readdir(/*turbopackIgnore: true*/ root, { withFileTypes: true }).catch(() => []);
  const dirs = clients.filter((d) => d.isDirectory()).map((d) => d.name);
  if (dirs.length === 0) return;
  const targets = await listAllDeliveryTargets();
  const tools = await listAllDeclaredTools();
  const names = new Map((await listClients()).map((c) => [c.id, c.name]));
  for (const client of dirs) {
    const whose = names.has(client) ? names.get(client) : `client ${client}`;
    for (const name of await jsonFiles(path.join(/*turbopackIgnore: true*/ root, client))) {
      const file = path.join(/*turbopackIgnore: true*/ root, client, `${name}.json`);
      await each(file, `delivery secret ${name} of ${whose}`, () => ({ mount: "delivery", kvPath: deliverySecretRef(client, name).slice("openbao:delivery/".length), reads: "fields" }), async () => {
        const to = deliverySecretRef(client, name);
        const fields = await fileFields(file);
        const held = await readDeliverySecret(to).catch(() => null);
        if (held && JSON.stringify(held) !== JSON.stringify(fields)) throw new Error(`${to} already holds another value`);
        if (!held) await writeDeliverySecret(client, name, fields, { create: true });
        for (const target of targets) {
          const next = renamed(target.spec, file, to);
          if (next.changed) target.spec = (await putDeliveryTarget(target.productId, target.name, next.spec)).spec;
        }
        for (const tool of tools) {
          const next = renamed(tool.spec, file, to);
          if (next.changed) tool.spec = (await putDeclaredTool(tool.productId, tool.name, next.spec)).spec;
        }
        return held ? "held" : "moved";
      });
    }
  }
}

/** Is this session over, for its secrets? Not on a rest: a resting Do's todo is still open. */
async function over(sessionId: string): Promise<boolean> {
  const live = liveSessions.get(sessionId);
  if (live && live.status !== "ended" && live.status !== "error") return false;
  const row = await getSession(sessionId);
  if (!row) return true;
  if (row.altitude === "todo") {
    const todo = await getTodo(row.attachId);
    return !todo || todo.state !== "open";
  }
  return !live;
}

export async function sweepSessionSecrets(): Promise<void> {
  await removeLeftAside(SESSION_SECRETS_ROOT);
  for (const id of await sessionsWithSecrets()) {
    if (await over(id)) await endSessionSecrets(id);
    else await renewSessionToken(id);
  }
}
