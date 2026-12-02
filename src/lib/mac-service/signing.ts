import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPrivateKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { credentialsForSession } from "../store/bound/credentials";
import { getMacJob } from "../store/bound/macs";
import { getProduct } from "../store/bound/products";
import { readCredentialValuesAsJob } from "../credential-files";
import { readDeliverySecret } from "../delivery/secrets";
import { readAscKey } from "../delivery/asc-key";
import type { SigningSource } from "./types";
import { removeTree } from "../remove-tree";

/**
 * Signing on the Mac service (AFK-645, P19 of AFK-634's plan): no Mac keeps
 * a signing identity. A job that signs names where its identity is, never
 * the identity itself; once it is running, its Mac's agent fetches the
 * material once (`POST /api/macs/agent/signing`), imports it into a
 * keychain of the job's own, signs, and deletes it when the job ends.
 *
 * Two homes, settled with AFK-630 on 13 Oct 2026:
 * - **Development signing is a working credential** of the product, for
 *   the job that builds (a Do's `mac_build` with `signing`): a till build is
 *   workshop work, and a development identity only installs on registered
 *   devices. afk's server reads it as a session of that job would.
 * - **Distribution signing and App Store Connect's key are delivery
 *   secrets** (ADR 0064), named by an `app-store` target and read only by
 *   afk's delivery code, for the delivery's own archive job.
 *
 * An identity's one shape, wherever it is held: `key` (PEM), `certificate`
 * (base64 DER, or PEM) and `profiles` (each .mobileprovision as base64). A
 * working credential holds it as one JSON object; a delivery secret holds
 * those three fields, `profiles` as a JSON array.
 */

export type { SigningSource } from "./types";

export interface SigningIdentity {
  key: string;
  certificate: string;
  profiles: string[];
}

/** An identity from what holds it: one JSON object, or a delivery secret's fields. */
export function readIdentity(held: Record<string, string> | string, where: string): SigningIdentity {
  let fields: Record<string, unknown>;
  if (typeof held === "string") {
    try {
      fields = JSON.parse(held) as Record<string, unknown>;
    } catch {
      throw new Error(`${where} is not a signing identity: it holds no JSON object of key, certificate and profiles`);
    }
  } else {
    fields = { ...held };
    if (typeof held.profiles === "string") {
      try {
        fields.profiles = JSON.parse(held.profiles);
      } catch {
        throw new Error(`${where}'s profiles are not a JSON array`);
      }
    }
    // A delivery secret copied from a working credential keeps the JSON as its `value`.
    if (!held.key && typeof held.value === "string") return readIdentity(held.value, where);
  }
  const key = typeof fields.key === "string" ? fields.key : "";
  const certificate = typeof fields.certificate === "string" ? fields.certificate : "";
  const profiles = Array.isArray(fields.profiles) ? fields.profiles.filter((p): p is string => typeof p === "string") : [];
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) throw new Error(`${where} has no private key`);
  if (!certificate) throw new Error(`${where} has no certificate yet: its key waits for Apple to issue one`);
  return { key, certificate, profiles };
}

const served = ((globalThis as unknown as { __afkSigningServed?: Set<string> }).__afkSigningServed ??= new Set<string>());

/**
 * The material for one running job, once, to the Mac running it. Refused to
 * any other Mac, before the job runs, after it ends, and a second time: a
 * restarted agent fails the job rather than fetch it again.
 */
export async function signingMaterial(macId: string, jobId: string): Promise<Record<string, unknown>> {
  const job = await getMacJob(jobId);
  if (!job || job.macId !== macId) throw new Error(`job ${jobId} is not this Mac's`);
  if (job.state !== "running" || !job.dispatchedAt) throw new Error(`job ${jobId} is not running`);
  const source = job.spec.signing as SigningSource | undefined;
  if (!source || typeof source !== "object") throw new Error(`job ${jobId} signs nothing`);
  if (served.has(jobId)) throw new Error(`job ${jobId}'s signing material was fetched already`);
  served.add(jobId);
  if (source.source === "working") {
    if (!job.sessionId) throw new Error(`job ${jobId} has no session to read its credential as`);
    const held = await credentialsForSession(job.sessionId);
    const credential = held?.credentials.find((c) => c.envVar === source.envVar);
    if (!held || !credential) throw new Error(`${source.envVar} no longer reaches this session's job`);
    const product = await getProduct(held.productId);
    const values = await readCredentialValuesAsJob([credential], { productId: held.productId, clientId: product?.clientId ?? "", job: held.job });
    return { ...readIdentity(values[source.envVar], source.envVar) };
  }
  const identity = readIdentity(await readDeliverySecret(source.identity), source.identity);
  const ascKey = readAscKey(await readDeliverySecret(source.ascKey), source.ascKey);
  const files: Record<string, string> = {};
  for (const [name, ref] of Object.entries(source.files ?? {})) {
    const held = await readDeliverySecret(ref);
    const value = held.value ?? (Object.keys(held).length === 1 ? Object.values(held)[0] : undefined);
    if (!value) throw new Error(`${ref} has no one value to write as ${name}`);
    files[name] = Buffer.from(value, "utf8").toString("base64");
  }
  return { ...identity, ascKey, files };
}

// ---------------------------------------------------------------------------
// Making an identity whose key never leaves afk's store (AFK-645).

/**
 * A new private key and its certificate signing request: the key goes
 * straight into the store, and only the CSR goes back, for the ops manager
 * to have Apple issue a certificate on it through App Store Connect's API.
 */
export async function makeKeyAndCsr(commonName: string): Promise<{ key: string; csr: string }> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const subject = `/CN=${commonName.replace(/[/\\=+,"<>;#]/g, " ").trim().slice(0, 60) || "afk"}`;
  // openssl reads the key from a file of its own, in a directory only this
  // process's user can enter, removed as soon as the CSR is made: a pipe is
  // not a file openssl can open everywhere (Linux's /dev/stdin is not).
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-csr-"));
  const keyFile = path.join(/*turbopackIgnore: true*/ dir, "key.pem");
  let csr: string;
  try {
    writeFileSync(keyFile, key, { mode: 0o600 });
    csr = await new Promise<string>((resolve, reject) => {
      execFile("openssl", ["req", "-new", "-key", keyFile, "-subj", subject, "-sha256"], { cwd: tmpdir(), timeout: 30_000 }, (err, stdout, stderr) =>
        err ? reject(new Error(`openssl could not make the CSR: ${(stderr || err.message).trim()}`)) : resolve(stdout),
      );
    });
  } finally {
    await removeTree(dir);
  }
  if (!csr.includes("BEGIN CERTIFICATE REQUEST")) throw new Error("openssl made no CSR");
  return { key, csr };
}

/** What a certificate says, once it is checked against the key it was issued for. */
export function checkCertificate(key: string, certificate: string): { subject: string; serial: string; validTo: string } {
  const pem = certificate.trim().startsWith("-----BEGIN")
    ? certificate.trim()
    : `-----BEGIN CERTIFICATE-----\n${certificate.replace(/\s+/g, "").match(/.{1,64}/g)?.join("\n") ?? ""}\n-----END CERTIFICATE-----`;
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new Error("that is not a certificate: give Apple's certificateContent, base64 DER, or PEM");
  }
  if (!cert.checkPrivateKey(createPrivateKey(key))) throw new Error("that certificate was not issued for this identity's key");
  return { subject: cert.subject.replace(/\n/g, ", "), serial: cert.serialNumber, validTo: cert.validTo };
}

/** A provisioning profile's name, UUID, team and expiry, read from the plist inside its signature. */
export function profileSummary(base64: string): { name: string; uuid: string; team: string | null; appId: string | null; expires: string | null } {
  const text = Buffer.from(base64.replace(/\s+/g, ""), "base64").toString("latin1");
  const start = text.indexOf("<?xml");
  const end = text.indexOf("</plist>");
  if (start < 0 || end < 0) throw new Error("that is not a provisioning profile: give Apple's profileContent, base64");
  const plist = text.slice(start, end);
  const value = (key: string, tag = "string") => new RegExp(`<key>${key}</key>\\s*<${tag}>([^<]*)</${tag}>`).exec(plist)?.[1] ?? null;
  const name = value("Name");
  const uuid = value("UUID");
  if (!name || !uuid) throw new Error("that provisioning profile has no name or UUID");
  const team = /<key>TeamIdentifier<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1] ?? null;
  return { name, uuid, team, appId: value("application-identifier"), expires: value("ExpirationDate", "date") };
}

/** An identity's state, in words a session may read: never the key. */
export function describeIdentity(held: Record<string, string> | string): Record<string, unknown> {
  const fields: Record<string, unknown> = typeof held === "string" ? (JSON.parse(held) as Record<string, unknown>) : { ...held };
  if (typeof fields.value === "string" && !fields.key) return describeIdentity(fields.value);
  const key = typeof fields.key === "string" ? fields.key : "";
  const certificate = typeof fields.certificate === "string" ? fields.certificate : "";
  const profiles = (typeof fields.profiles === "string" ? (JSON.parse(fields.profiles) as string[]) : (fields.profiles as string[] | undefined)) ?? [];
  return {
    key: key ? "held" : "missing",
    certificate: certificate && key ? checkCertificate(key, certificate) : "none yet",
    profiles: profiles.map((p) => profileSummary(p)),
  };
}
