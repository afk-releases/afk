import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isOpenBaoRef, kvDelete, kvList, kvRead, kvWrite, OpenBaoError, openBaoConfig, REF_PREFIX, serverLogin } from "../openbao";
import { SECRETS_DIR } from "../repo-path";

/**
 * Delivery credentials (AFK-636, ADR 0064): the fifth kind of secret in
 * ADR 0060's table. A target names each one as a reference; only this
 * module reads them, for afk's delivery code, and never hands one to a
 * session or a check.
 *
 * - `openbao:delivery/<scope>/clients/<client>/<name>`, on an instance on
 *   OpenBao, read with the server's own token (its policy reads
 *   `delivery/<scope>/*`, `deploy/hub/openbao/board.py`). A reference into another
 *   scope is refused, so the tier never reaches the real board's.
 * - A path to a file, on an instance that keeps its secrets in files (the
 *   tier's fixture targets, a scratch server, a test). A JSON object's
 *   fields are the secret's; anything else is its one field, `value`.
 */
export async function readDeliverySecret(ref: string): Promise<Record<string, string>> {
  if (isOpenBaoRef(ref)) {
    const config = openBaoConfig();
    if (!config) throw new Error(`${ref} is in OpenBao, and this afk is not on OpenBao`);
    const [mount, ...rest] = ref.slice(REF_PREFIX.length).split("/");
    if (mount !== "delivery" || rest[0] !== config.scope || rest.length < 2) {
      throw new Error(`${ref} is not a delivery secret of this afk's (openbao:delivery/${config.scope}/…)`);
    }
    const data = await kvRead(await serverLogin(config), "delivery", rest.join("/"), config);
    if (!data) throw new Error(`${ref} holds nothing`);
    return data;
  }
  let text: string;
  try {
    text = readFileSync(/*turbopackIgnore: true*/ ref, "utf8");
  } catch {
    throw new Error(`the delivery credential ${ref} can't be read`);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    }
  } catch {}
  return { value: text.trim() };
}

/** One field of a delivery secret: `field`, or the only one it has. */
export async function deliveryToken(ref: string, field = "token"): Promise<string> {
  const data = await readDeliverySecret(ref);
  const value = data[field] ?? data.value ?? (Object.keys(data).length === 1 ? Object.values(data)[0] : undefined);
  if (!value) throw new Error(`the delivery credential ${ref} has no ${field}`);
  return value;
}

const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * Where a client's delivery secret `name` is held: its reference, as a
 * target names it. In OpenBao on an instance on it; otherwise a mode-600
 * file under afk's secrets directory (a scratch server, a test).
 */
export function deliverySecretRef(clientId: string, name: string): string {
  if (!SECRET_NAME.test(name)) throw new Error("a delivery secret's name is lower-case letters, digits, '.', '_' or '-'");
  const config = openBaoConfig();
  if (config) return `${REF_PREFIX}delivery/${config.scope}/clients/${clientId}/${name}`;
  return path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "delivery", clientId, `${name}.json`);
}

/** Whether a client's delivery secret `name` holds anything. */
export async function deliverySecretExists(clientId: string, name: string): Promise<boolean> {
  try {
    await readDeliverySecret(deliverySecretRef(clientId, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a client's delivery secret (AFK-645): only afk's server, for the
 * ops manager's tools, which copy or generate a value and never hand it to
 * a session, and for a signed-in person's paste on the client's Credentials
 * card (AFK-1932), which reaches the store through no session. Its policy writes `delivery/<scope>/clients/*` (`board.py`). The
 * reference is what a target then names.
 *
 * `create: true` writes only where the name holds nothing, checked by the
 * store in the write itself (KV v2's `cas: 0`, or a file opened `wx`), so a
 * failed read before it can't let a key in use be written over (AFK-2274).
 */
export async function writeDeliverySecret(clientId: string, name: string, data: Record<string, string>, options?: { create?: boolean }): Promise<string> {
  const ref = deliverySecretRef(clientId, name);
  const held = () => new Error(`the delivery secret ${name} holds something already`);
  if (isOpenBaoRef(ref)) {
    const config = openBaoConfig()!;
    try {
      await kvWrite(await serverLogin(config), "delivery", ref.slice(`${REF_PREFIX}delivery/`.length), data, config, options?.create ? { cas: 0 } : undefined);
    } catch (e) {
      if (options?.create && e instanceof OpenBaoError && e.status === 400 && /check-and-set/i.test(e.message)) throw held();
      throw e;
    }
    return ref;
  }
  mkdirSync(path.dirname(ref), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(ref, JSON.stringify(data), { mode: 0o600, ...(options?.create ? { flag: "wx" } : {}) });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw held();
    throw e;
  }
  return ref;
}

/**
 * Remove a client's delivery secret (AFK-8310), on a signed-in person's
 * press on the client's Credentials card: every version and its metadata in
 * OpenBao, or its file. Whether anything still names it is the caller's to
 * ask first (`secretHolders`, `client-secrets.ts`).
 */
export async function removeDeliverySecret(clientId: string, name: string): Promise<void> {
  const ref = deliverySecretRef(clientId, name);
  if (isOpenBaoRef(ref)) {
    const config = openBaoConfig()!;
    await kvDelete(await serverLogin(config), "delivery", ref.slice(`${REF_PREFIX}delivery/`.length), config);
    return;
  }
  rmSync(/*turbopackIgnore: true*/ ref, { force: true });
}

/**
 * The names of a client's delivery secrets (AFK-1932), as the client's
 * Credentials card lists them: never what one holds.
 */
export async function listDeliverySecrets(clientId: string): Promise<string[]> {
  const config = openBaoConfig();
  if (config) {
    const keys = await kvList(await serverLogin(config), "delivery", `${config.scope}/clients/${clientId}`, config);
    return keys.filter((k) => !k.endsWith("/")).sort();
  }
  const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "delivery", clientId);
  if (!existsSync(/*turbopackIgnore: true*/ dir)) return [];
  return readdirSync(/*turbopackIgnore: true*/ dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length)).sort();
}

/**
 * A build secret's value (AFK-1168): the delivery secret's field named as
 * its BuildKit id, else its `value`, else its only field. Read only by a
 * target's own delivery build, for buildctl's `--secret`.
 */
export async function readBuildSecret(ref: string, id: string): Promise<{ field: string; value: string }> {
  const data = await readDeliverySecret(ref);
  const keys = Object.keys(data);
  const field = id in data ? id : "value" in data ? "value" : keys.length === 1 ? keys[0] : null;
  if (!field || !data[field]) throw new Error(`the delivery secret ${ref} has no field ${id} or value, and more than one other, so the build secret ${id} can't be told from it`);
  return { field, value: data[field] };
}

/** The key's read, kept on globalThis once it answers, since the routes and clocks that deliver are bundled apart (AFK-14254). */
const keyRead = globalThis as unknown as { __afkBuildSecretKey?: Promise<Buffer> };

/**
 * The server's own key for {@link deliveryBuildArg}: made once, kept under afk's secrets directory, never beside an image's record.
 * Read through `node:fs/promises`, since the secrets directory is on a hub's shared volume, and kept once read (AFK-14254);
 * a read that fails is dropped, so the next delivery reads it again.
 */
function buildSecretKey(): Promise<Buffer> {
  return (keyRead.__afkBuildSecretKey ??= readBuildSecretKey().catch((e: unknown) => {
    keyRead.__afkBuildSecretKey = undefined;
    throw e;
  }));
}

async function readBuildSecretKey(): Promise<Buffer> {
  const file = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "build-secret-hmac.key");
  await mkdir(/*turbopackIgnore: true*/ SECRETS_DIR, { recursive: true, mode: 0o700 });
  try {
    await writeFile(/*turbopackIgnore: true*/ file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return Buffer.from((await readFile(/*turbopackIgnore: true*/ file, "utf8")).trim(), "hex");
}

/**
 * The build arg a delivery build that mounts secrets passes (AFK-1168), and
 * its Dockerfile must declare (`ARG AFK_DELIVERY_BUILD`) before the step
 * that mounts one. BuildKit keeps a secret out of its cache key, so without
 * it the target's build would reuse an environment's cached step, built with
 * no secret, and an environment's build would reuse the target's.
 */
export const DELIVERY_BUILD_ARG = "AFK_DELIVERY_BUILD";

/** Its value: the target, and an HMAC of every secret the build mounts, so a rotation changes it too. */
export async function deliveryBuildArg(target: string, secrets: Record<string, { ref: string; value: string }>): Promise<string> {
  const h = createHmac("sha256", await buildSecretKey());
  for (const [id, x] of Object.entries(secrets).sort(([a], [b]) => a.localeCompare(b))) h.update(`${id}\0${x.ref}\0${x.value}\0`);
  return `${target}:${h.digest("hex").slice(0, 32)}`;
}

/**
 * Why a Dockerfile's secret mounts aren't keyed apart, or null where they
 * are: every stage holding a `RUN --mount=type=secret` declares
 * {@link DELIVERY_BUILD_ARG} after its `FROM` and before its first such
 * step. An ARG keys only the steps of its own stage, so one above the first
 * `FROM`, or in another stage, keys nothing.
 */
export function deliveryBuildArgProblem(dockerfile: string): string | null {
  // Instructions, with continuation lines joined and comments dropped.
  const lines: string[] = [];
  let held = "";
  for (const raw of dockerfile.split("\n")) {
    if (!held && /^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s+$/, "");
    if (line.endsWith("\\")) {
      held += `${line.slice(0, -1)} `;
      continue;
    }
    lines.push(held + line);
    held = "";
  }
  if (held) lines.push(held);
  let stage = -1;
  let declared = false;
  let mounts = 0;
  const arg = new RegExp(`^\\s*ARG\\s+(?:\\S+\\s+)*${DELIVERY_BUILD_ARG}(?:=\\S*)?(?:\\s|$)`, "i");
  for (const line of lines) {
    if (/^\s*FROM\s/i.test(line)) {
      stage++;
      declared = false;
      continue;
    }
    if (stage >= 0 && arg.test(line)) declared = true;
    if (/^\s*RUN\s/i.test(line) && /--mount=(?:\S*,)?type=secret(?:,|\s|$)/i.test(line)) {
      mounts++;
      if (!declared) return `stage ${stage + 1} mounts a secret before it declares ARG ${DELIVERY_BUILD_ARG}`;
    }
  }
  return mounts === 0 ? "it mounts no secret (RUN --mount=type=secret,id=…)" : null;
}
