import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChangeItem } from "../domain/declared-tools";
import type { TargetConfigStore } from "../domain/releases";
import { run, tool } from "./exec";
import { readDeliverySecret } from "./secrets";
import { removeTree } from "../remove-tree";

/**
 * A target's config and secrets (AFK-636): which keys change in the
 * target's own store, by name and hash, never by value. What the store
 * should hold is a delivery secret the target names (`source`); what it
 * holds now is read from the hashes afk wrote beside each key when it last
 * wrote it, so a value is never read back out of the target. A key someone
 * changed by hand carries no hash of afk's, and shows as changing.
 */

export type DesiredConfig = Record<string, string>;

/** The annotation (on a Secret) or tag prefix that carries a key's hash. */
export const HASH_ANNOTATION = "afk.dev/sha256.";
const HASH_TAG = "afk-sha256";

export const hashOf = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;

/** The change set's config lines: each key whose hash differs, by name. `live` null is a store that doesn't exist yet. */
export function configChanges(want: DesiredConfig, live: Record<string, string | null> | null, where: string): ChangeItem[] {
  const have = live ?? {};
  const items: ChangeItem[] = [];
  for (const key of Object.keys(want).sort()) {
    const to = hashOf(want[key]);
    const from = key in have ? (have[key] ?? "unknown") : null;
    if (from !== to) items.push({ adapter: "config", what: key, where, from, to });
  }
  for (const key of Object.keys(have).sort()) if (!(key in want)) items.push({ adapter: "config", what: key, where, from: have[key] ?? "unknown", to: null });
  return items;
}

/* ---------- Azure Key Vault ---------- */

/**
 * az as the target's own service principal, in an az config directory of
 * this call's own, so it never signs the user's az out or in. The
 * credential holds `tenant`, `appId` and `certificate` (a PEM with its
 * private key), written to a file of this call's own: az takes a client
 * secret only on its command line, where any process could read it.
 */
async function asTarget<T>(store: Extract<TargetConfigStore, { store: "key-vault" }>, fn: (az: (args: string[]) => ReturnType<typeof run>) => Promise<T>): Promise<T> {
  const c = await readDeliverySecret(store.credential);
  if (!c.tenant || !c.appId || !c.certificate) throw new Error(`the credential ${store.credential} has no tenant, appId and certificate`);
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-az-"));
  const env = { AZURE_CONFIG_DIR: dir };
  const az = (args: string[]) => run(tool("az"), args, { env, timeout: 5 * 60_000 });
  try {
    const pem = path.join(/*turbopackIgnore: true*/ dir, "sp.pem");
    writeFileSync(pem, c.certificate, { mode: 0o600 });
    const login = await az(["login", "--service-principal", "--tenant", c.tenant, "--username", c.appId, "--certificate", pem, "--allow-no-subscriptions", "-o", "none"]);
    if (!login.ok) throw new Error(`signing in as ${c.appId} failed: ${login.out.slice(-500)}`);
    return await fn(az);
  } finally {
    await removeTree(dir);
  }
}

/** Each secret's hash as afk last wrote it, by name; the names only, never a value. */
export async function keyVaultHashes(store: Extract<TargetConfigStore, { store: "key-vault" }>): Promise<Record<string, string | null>> {
  return asTarget(store, async (az) => {
    const r = await az(["keyvault", "secret", "list", "--vault-name", store.vault, "--query", "[].{name:name,tags:tags}", "-o", "json"]);
    if (!r.ok) throw new Error(`listing ${store.vault}'s secrets failed: ${r.out.slice(-500)}`);
    const rows = JSON.parse(r.stdout || "[]") as { name: string; tags?: Record<string, string> | null }[];
    return Object.fromEntries(rows.map((row) => [row.name, row.tags?.[HASH_TAG] ?? null]));
  });
}

/** Write each key whose hash differs, tagged with its hash. A key the source no longer names is left: deleting a vault's secret is the user's. */
export async function writeKeyVault(store: Extract<TargetConfigStore, { store: "key-vault" }>, want: DesiredConfig): Promise<void> {
  const live = await keyVaultHashes(store);
  await asTarget(store, async (az) => {
    const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-kv-"));
    try {
      for (const [key, value] of Object.entries(want)) {
        const hash = hashOf(value);
        if (live[key] === hash) continue;
        const file = path.join(/*turbopackIgnore: true*/ dir, "value");
        writeFileSync(file, value, { mode: 0o600 });
        const r = await az(["keyvault", "secret", "set", "--vault-name", store.vault, "--name", key, "--file", file, "--tags", `${HASH_TAG}=${hash}`, "-o", "none"]);
        rmSync(file, { force: true });
        if (!r.ok) throw new Error(`writing ${key} into ${store.vault} failed: ${r.out.slice(-500)}`);
      }
    } finally {
      await removeTree(dir);
    }
  });
}
