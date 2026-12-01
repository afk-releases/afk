import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";

/**
 * An Ed25519 signing key born in a delivery secret (AFK-2274): a bundle
 * signer's, made by the ops manager's `signing_key` and read only by
 * afk's delivery code, as a build secret or a Mac job's file. The secret
 * holds the private half as PKCS#8 PEM in its one field, `value`, as
 * `openssl genpkey -algorithm ed25519` writes one; only the public half is
 * ever answered.
 */

export interface SigningKeyPublic {
  /** The raw 32 bytes in standard base64, padded: `openssl pkey -pubout -outform DER | tail -c 32 | base64`. */
  raw: string;
  /** The SPKI PEM. */
  pem: string;
}

function publicOf(key: KeyObject): SigningKeyPublic {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return { raw: der.subarray(-32).toString("base64"), pem: createPublicKey(key).export({ format: "pem", type: "spki" }).toString() };
}

/** A new key, made in memory: the PEM goes straight into the store, and only the public half back. */
export function makeSigningKey(): { pem: string; public: SigningKeyPublic } {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), public: publicOf(privateKey) };
}

/**
 * The public half of a key a delivery secret holds: its `value` alone, and
 * only where that is an Ed25519 private key. Anything else gets the same
 * fixed refusal, crypto's own error never passed on, so no other secret's
 * content is said.
 */
export function signingKeyPublic(held: Record<string, string>, name: string): SigningKeyPublic {
  const refused = new Error(`the delivery secret ${name} holds no Ed25519 signing key`);
  const value = held.value;
  if (typeof value !== "string" || !value.includes("PRIVATE KEY")) throw refused;
  let key: KeyObject;
  try {
    key = createPrivateKey(value);
  } catch {
    throw refused;
  }
  if (key.asymmetricKeyType !== "ed25519") throw refused;
  return publicOf(key);
}
