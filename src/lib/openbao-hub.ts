import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadOpenBaoConfig } from "./openbao";
import { SECRETS_DIR } from "./repo-path";
import { log } from "./log";

/**
 * The board's own way into a hub's OpenBao (AFK-2005).
 *
 * The cutover restores the M5's OpenBao into the hub, and with it the
 * `jwt-board` mount, which trusts only the M5's signing key: a file on the
 * M5's disk, never in OpenBao. So a hub makes a key of its own instead, as it
 * makes its cells key (`cells/openbao-jwt.ts`): at every boot, if it is
 * missing, `openbao-jwt.pem` in afk's secrets directory, with its public half
 * beside it, and `openbao.json` naming the hub's OpenBao, its internal CA and
 * that key. The user's post-restore run, `deploy/hub/openbao/cells.py`, reads
 * the public half from the server's pod and points `jwt-board` at it alone, so
 * the private key never leaves the pod and the M5's stops being trusted.
 *
 * Until this hub is the real board (AFK-1930's `AFK_REAL_BOARD`), nothing
 * reads the file: `openBaoConfig` looks for it only on the real board.
 */

export function hubBoardKeyFiles(dir = SECRETS_DIR) {
  return {
    priv: path.join(/*turbopackIgnore: true*/ dir, "openbao-jwt.pem"),
    pub: path.join(/*turbopackIgnore: true*/ dir, "openbao-jwt.pub.pem"),
    config: path.join(/*turbopackIgnore: true*/ dir, "openbao.json"),
  };
}

/** A file's text, or null where there is none. */
async function textOf(file: string): Promise<string | null> {
  try {
    return await readFile(/*turbopackIgnore: true*/ file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Make the key, its public half and `openbao.json` where any is missing or
 * out of date. The key is never replaced: `jwt-board` trusts it once
 * `cells.py` has run. Returns the public half, PEM, which is not a secret.
 * Every call goes through `node:fs/promises`, since it runs as a server
 * takes the lease and the directory is on a hub's shared volume, and ends
 * by reading `openbao.json` again for `openBaoConfig`, whichever replica
 * wrote it last (AFK-14248).
 */
export async function ensureHubBoardKey(env: Record<string, string | undefined> = process.env, dir = SECRETS_DIR): Promise<string | null> {
  const addr = env.AFK_CELLS_OPENBAO_ADDR?.trim().replace(/\/+$/, "");
  if (!addr) return null;
  const files = hubBoardKeyFiles(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let priv = await textOf(files.priv);
  if (priv === null) {
    const pair = generateKeyPairSync("rsa", { modulusLength: 3072 });
    try {
      await writeFile(files.priv, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
      log.info("openbao-hub", `made the board's OpenBao signing key, ${files.priv}`);
    } catch (e) {
      // The other replica made it first: use that one.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    priv = await readFile(/*turbopackIgnore: true*/ files.priv, "utf8");
  }
  const pub = createPublicKey(createPrivateKey(priv)).export({ type: "spki", format: "pem" }).toString();
  if ((await textOf(files.pub)) !== pub) await writeFile(files.pub, pub, { mode: 0o644 });
  const ca = env.AFK_CELLS_OPENBAO_CA_FILE?.trim();
  const want = JSON.stringify({ addr, scope: "board", key: files.priv, ...(ca ? { ca } : {}) }, null, 2) + "\n";
  if ((await textOf(files.config)) !== want) {
    await writeFile(files.config, want, { mode: 0o600 });
    log.info("openbao-hub", `wrote ${files.config}: the board's OpenBao at ${addr}`);
  }
  await loadOpenBaoConfig();
  return pub;
}
