import { z } from "zod";
import { claimCredentialChange, createChangingCredential, endCredentialChange, listCredentials, removeCredential } from "../store/bound/credentials";
import { getProduct } from "../store/bound/products";
import { addCredential, readCredentialValuesAsJob, replaceCredentialContent } from "../credential-files";
import { SESSION_CREDENTIAL_JOBS, type Credential, type CredentialJob } from "../domain/credentials";
import { deliverySecretExists, deliverySecretRef, readDeliverySecret, writeDeliverySecret } from "../delivery/secrets";
import { makeSigningKey, signingKeyPublic } from "../delivery/signing-key";
import { checkCertificate, describeIdentity, makeKeyAndCsr, profileSummary } from "../mac-service/signing";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The ops manager's hands on signing material and delivery secrets
 * (AFK-645, settled with AFK-630 on 13 Oct 2026): every value is made or
 * copied by afk's server and never passes through a session.
 *
 * - `store_delivery_secret` copies one of the ops manager's own working
 *   credentials (an App Store Connect key, say) into a delivery
 *   secret of the product's client, which a delivery target then names.
 * - `signing_identity` makes an identity whose private key is born in the
 *   store: `generate` keeps the key and hands back only a CSR, which the ops
 *   manager has Apple issue a certificate on through App Store Connect's
 *   API; `attach` stores that certificate and its profiles beside the key,
 *   checked against it. A distribution identity is a delivery secret; a
 *   development identity (a till's) is a working credential of the product,
 *   which a build names with `signing`.
 * - `signing_key` makes an Ed25519 key in a delivery secret (AFK-2274), a
 *   bundle signer's, and answers only its public half; a target names the
 *   secret as a build secret or a Mac job's file.
 */

const VAR = /^[A-Z_][A-Z0-9_]{0,63}$/;

export function signingIdentityTools(productId: string, sessionId: string): HarnessTool[] {
  const product = async () => {
    const p = await getProduct(productId);
    if (!p) throw new Error(`no product ${productId}`);
    return p;
  };
  /** One of this product's own credentials, by variable. */
  const credentialNamed = async (envVar: string): Promise<Credential | null> => (await listCredentials(productId)).find((c) => c.envVar === envVar) ?? null;
  const readWorking = async (credential: Credential, job: CredentialJob): Promise<string> => {
    const p = await product();
    return (await readCredentialValuesAsJob([credential], { productId, clientId: p.clientId, job }))[credential.envVar];
  };
  void sessionId;
  return [
    defTool(
      "store_delivery_secret",
      "Copy one of your own working credentials into a delivery secret of this product's client, where afk's delivery code (and a delivery's signing job) reads it and no session or check ever does: e.g. the App Store Connect key an `app-store` target names. The value goes from the store to the store; you never see it. The answer is the reference a target names (`openbao:delivery/<scope>/clients/<client>/<name>`). A secret already there is replaced only with `replace: true`.",
      {
        name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/).describe("The delivery secret's name, e.g. asc-key"),
        from_credential: z.string().regex(VAR).describe("One of your own working credentials, by variable, e.g. ASC_TEAM_KEY"),
        replace: z.boolean().optional(),
      },
      async ({ name, from_credential, replace }) => {
        const p = await product();
        const credential = await credentialNamed(from_credential);
        if (!credential?.jobs.includes("ops_manager")) throw new Error(`${p.name} has no credential ${from_credential} that reaches the ops manager`);
        if (!replace && (await deliverySecretExists(p.clientId, name))) throw new Error(`the delivery secret ${name} holds something already: replace: true to write over it`);
        const value = await readWorking(credential, "ops_manager");
        const ref = await writeDeliverySecret(p.clientId, name, { value });
        return JSON.stringify({ stored: ref, from: from_credential });
      },
    ),
    defTool(
      "signing_key",
      "Make an Ed25519 signing key whose private half never leaves afk's store (AFK-2274), such as a bundle signer's. `generate` makes the key in afk's server, straight into a new delivery secret of this product's client, as PKCS#8 PEM in its one field, and answers only the public half: `raw`, its 32 bytes in base64, as `openssl pkey -pubout -outform DER | tail -c 32 | base64` prints them, and its PEM. A name that holds anything already is refused; a rotation is a new name and a change to the target. `public` answers the public half of a key made here again. A target names the reference it answers as a build secret (`buildSecrets`) or a file for an `app-store` target's steps (`files`).",
      {
        action: z.enum(["generate", "public"]),
        name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/).describe("The delivery secret's name, e.g. bundle-signing-2027"),
      },
      async ({ action, name }) => {
        const p = await product();
        if (action === "generate") {
          const key = makeSigningKey();
          const ref = await writeDeliverySecret(p.clientId, name, { value: key.pem }, { create: true });
          return JSON.stringify({ stored: ref, public: key.public });
        }
        const ref = deliverySecretRef(p.clientId, name);
        const held = await readDeliverySecret(ref).catch(() => {
          throw new Error(`the delivery secret ${name} can't be read`);
        });
        return JSON.stringify({ key: ref, public: signingKeyPublic(held, name) });
      },
    ),
    defTool(
      "signing_identity",
      "Make or finish a signing identity whose private key never leaves afk's store (AFK-645). `generate` makes the key and returns only the CSR: have Apple issue a certificate on it through App Store Connect's API (POST /v1/certificates with csrContent, certificateType DISTRIBUTION or DEVELOPMENT) and make the profiles, then `attach` the certificate's certificateContent and each profile's profileContent (base64), which are checked against the key and stored beside it. `status` lists what an identity contains, never the key. `home: \"delivery\"` is a distribution identity, a delivery secret an `app-store` target names; `home: \"working\"` is development signing, a working credential of this product (for `jobs`, Do by default) that a till build names with mac_build `signing`. Revoke a certificate at Apple before you discard the identity.",
      {
        action: z.enum(["generate", "attach", "status"]),
        home: z.enum(["delivery", "working"]),
        name: z.string().min(1).max(64).describe("A delivery secret's name (lower-case, e.g. till-distribution), or a working credential's variable (e.g. DEV_SIGNING)"),
        common_name: z.string().min(1).max(60).optional().describe("generate: the CSR's common name, e.g. afk shop distribution"),
        certificate: z.string().min(1).max(20_000).optional().describe("attach: Apple's certificateContent (base64 DER) or PEM"),
        profiles: z.array(z.string().min(1).max(200_000)).max(10).optional().describe("attach: each profile's profileContent, base64"),
        jobs: z.array(z.enum(SESSION_CREDENTIAL_JOBS)).min(1).max(10).optional().describe("generate, working: the jobs the credential reaches (do by default)"),
      },
      async (args) => {
        const p = await product();
        const delivery = args.home === "delivery";
        if (delivery && !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(args.name)) throw new Error("a delivery secret's name is lower-case letters, digits, '.', '_' or '-'");
        if (!delivery && !VAR.test(args.name)) throw new Error("a working credential's variable is upper-case letters, digits and '_'");

        if (args.action === "generate") {
          if (delivery ? await deliverySecretExists(p.clientId, args.name) : await credentialNamed(args.name)) {
            throw new Error(`${args.name} holds an identity already: one identity per name, so a key is never lost by a second generate`);
          }
          const { key, csr } = await makeKeyAndCsr(args.common_name ?? `afk ${p.slug}`);
          let where: string;
          if (delivery) {
            where = await writeDeliverySecret(p.clientId, args.name, { key }, { create: true });
          } else {
            const jobs = (args.jobs ?? ["do"]) as CredentialJob[];
            await addCredential({
              owner: { productId },
              ownerName: p.slug,
              envVar: args.name,
              jobs,
              content: JSON.stringify({ key }),
              create: (filePath, change) => createChangingCredential({ owner: { productId }, envVar: args.name, jobs, filePath }, change),
              remove: removeCredential,
              end: endCredentialChange,
            });
            where = `${args.name}, a working credential of ${p.name} for ${jobs.join(", ")}`;
          }
          return JSON.stringify({ generated: where, csr, next: "Have Apple issue a certificate on this CSR, make the profiles, then attach them." });
        }

        if (args.action === "attach") {
          if (!args.certificate) throw new Error("attach the certificate Apple issued");
          const profiles = args.profiles ?? [];
          const summaries = profiles.map((x) => profileSummary(x));
          if (delivery) {
            const held = await readDeliverySecret(deliverySecretRef(p.clientId, args.name)).catch(() => null);
            if (!held?.key) throw new Error(`${args.name} holds no key: generate it first`);
            const checked = checkCertificate(held.key, args.certificate);
            const ref = await writeDeliverySecret(p.clientId, args.name, { key: held.key, certificate: args.certificate.trim(), profiles: JSON.stringify(profiles) });
            return JSON.stringify({ attached: ref, certificate: checked, profiles: summaries });
          }
          const credential = await credentialNamed(args.name);
          if (!credential) throw new Error(`${p.name} has no credential ${args.name}: generate it first`);
          const held = JSON.parse(await readWorking(credential, credential.jobs[0])) as { key?: string };
          if (!held.key) throw new Error(`${args.name} holds no key`);
          const checked = checkCertificate(held.key, args.certificate);
          await replaceCredentialContent(credential, JSON.stringify({ key: held.key, certificate: args.certificate.trim(), profiles }), {
            claim: (change) => claimCredentialChange(credential.id, change),
            end: endCredentialChange,
          });
          return JSON.stringify({ attached: args.name, jobs: credential.jobs, certificate: checked, profiles: summaries });
        }

        if (delivery) return JSON.stringify({ identity: deliverySecretRef(p.clientId, args.name), ...describeIdentity(await readDeliverySecret(deliverySecretRef(p.clientId, args.name))) });
        const credential = await credentialNamed(args.name);
        if (!credential) throw new Error(`${p.name} has no credential ${args.name}`);
        return JSON.stringify({ identity: args.name, jobs: credential.jobs, ...describeIdentity(await readWorking(credential, credential.jobs[0])) });
      },
    ),
  ];
}
