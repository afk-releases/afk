import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { signingIdentityTools } from "../tools/signing-identity";
import { deliverySecretRef, readBuildSecret, readDeliverySecret, writeDeliverySecret } from "./secrets";
import { signingKeyPublic } from "./signing-key";

/**
 * An Ed25519 signing key born in a delivery secret (AFK-2274): the ops
 * manager's `signing_key` answers its public half alone, refuses a name
 * that holds anything, and leaves a PEM a target's readers find.
 */

/** A name of this test's own: the products a test makes share one client. */
const fresh = (name: string) => `${name}-${Math.random().toString(36).slice(2, 8)}`;

async function tool() {
  const product = await createProduct(`Keys ${Math.random().toString(36).slice(2)}`);
  const signingKey = signingIdentityTools(product.id, "ops-manager-session").find((t) => t.name === "signing_key")!;
  const call = async (args: { action: "generate" | "public"; name: string }) => JSON.parse((await signingKey.run(args as never)) as string) as Record<string, unknown>;
  return { product, call };
}

/** The raw public key as the bundler's trusted-keys.json takes it, from openssl itself. */
function opensslRaw(pem: string): string {
  const der = execFileSync("openssl", ["pkey", "-pubout", "-outform", "DER"], { cwd: tmpdir(), input: pem });
  return der.subarray(-32).toString("base64");
}

describe("signing_key", () => {
  it("makes the key in a new delivery secret and answers only its public half, as openssl reads it", async () => {
    const bundleSigning = fresh("bundle-signing");
    const { product, call } = await tool();
    const answer = await call({ action: "generate", name: bundleSigning });
    expect(JSON.stringify(answer)).not.toContain("PRIVATE KEY");
    const ref = deliverySecretRef(product.clientId, bundleSigning);
    expect(answer.stored).toBe(ref);
    const pub = answer.public as { raw: string; pem: string };
    expect(pub.raw).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(pub.pem).toMatch(/^-----BEGIN PUBLIC KEY-----/);

    const held = await readDeliverySecret(ref);
    expect(Object.keys(held)).toEqual(["value"]);
    expect(held.value).toMatch(/^-{5}BEGIN PRIVATE KEY-{5}/);
    expect(opensslRaw(held.value)).toBe(pub.raw);
    expect(createPublicKey(held.value).export({ format: "pem", type: "spki" }).toString()).toBe(pub.pem);

    expect(await call({ action: "public", name: bundleSigning })).toEqual({ key: ref, public: pub });
  });

  it("refuses a name that holds anything, and leaves what it holds as it was", async () => {
    const ascKey = fresh("asc-key");
    const bundleSigning = fresh("bundle-signing");
    const { product, call } = await tool();
    const first = await call({ action: "generate", name: bundleSigning });
    const before = await readDeliverySecret(deliverySecretRef(product.clientId, bundleSigning));
    await expect(call({ action: "generate", name: bundleSigning })).rejects.toThrow(/holds something already/);
    expect(await readDeliverySecret(deliverySecretRef(product.clientId, bundleSigning))).toEqual(before);
    expect((await call({ action: "public", name: bundleSigning })).public).toEqual(first.public);

    await writeDeliverySecret(product.clientId, ascKey, { value: "ABC123DEF4 69a6de7f-0000-47e3-e053-5b8c7c11a4d1 secret" });
    await expect(call({ action: "generate", name: ascKey })).rejects.toThrow(/holds something already/);
  });

  it("leaves a PEM a build secret reads", async () => {
    const bundleSigning = fresh("bundle-signing");
    const { product, call } = await tool();
    const answer = await call({ action: "generate", name: bundleSigning });
    const { value } = await readBuildSecret(deliverySecretRef(product.clientId, bundleSigning), "bundle_signing_key");
    expect(opensslRaw(value)).toBe((answer.public as { raw: string }).raw);
  });

  it("answers no other secret's public half, and says nothing of what one holds", async () => {
    const ascKey = fresh("asc-key");
    const rsaValue = fresh("rsa-value");
    const tillDistribution = fresh("till-distribution");
    const { product, call } = await tool();
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await writeDeliverySecret(product.clientId, tillDistribution, { key: rsa, certificate: "MIIB", profiles: "[]" });
    await writeDeliverySecret(product.clientId, rsaValue, { value: rsa });
    await writeDeliverySecret(product.clientId, ascKey, { value: `ABC123DEF4 69a6de7f-0000-47e3-e053-5b8c7c11a4d1 ${"-".repeat(5)}BEGIN PRIVATE KEY${"-".repeat(5)}nonsense` });
    for (const name of [tillDistribution, rsaValue, ascKey]) {
      const refusal = await call({ action: "public", name }).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(refusal).toBe(`the delivery secret ${name} holds no Ed25519 signing key`);
    }
    await expect(call({ action: "public", name: "nothing-here" })).rejects.toThrow("the delivery secret nothing-here can't be read");
    expect(() => signingKeyPublic({ value: "not a key" }, "x")).toThrow("the delivery secret x holds no Ed25519 signing key");
  });
});
