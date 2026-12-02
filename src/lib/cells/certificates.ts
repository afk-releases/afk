import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { kube, ownNamespace } from "./kube";
import { removeTree } from "../remove-tree";

const exec = promisify(execFile);

/**
 * A cell's client certificate for the door's machines hostname (AFK-811),
 * signed by the hub's own CA.
 *
 * The CA's key never leaves cert-manager: afk's server hands the cell's CSR
 * to cert-manager as a CertificateRequest against the hub's machines issuer,
 * waits for it, and returns what cert-manager signed. Short-lived (48 h), so
 * the agent renews it with the one it holds, on the machines hostname.
 *
 * The subject is fixed to the cell: a certificate whose common name is not
 * `afk-cell:<cell id>` is refused and its request deleted, so a join token
 * mints only its own cell's certificate. The door checks only that the CA
 * signed it; afk's own cell token still says which cell is calling.
 *
 * **Where the hub has no cert-manager** (AFK-1210: afk-integration, a whole
 * hub in a virtual cluster in a cell), `AFK_CELLS_CA_DIR` names a directory
 * holding the machines CA's `ca.crt` and `ca.key`, which its chart made, and
 * afk signs with openssl itself, under the same subject rule and lifetime.
 */

export const CERT_DURATION = "48h";

export interface SignedCertificate {
  certificate: string;
  ca: string;
  notAfter: string;
}

/** The common name a cell's CSR must carry. */
export function cellCommonName(cellId: string): string {
  return `afk-cell:${cellId}`;
}

/** The common name a Mac's CSR must carry (AFK-1931): a Mac joins the same door, on the same CA. */
export function macCommonName(macId: string): string {
  return `afk-mac:${macId}`;
}

/** Which machine a certificate is for: its common name, and the label its CertificateRequest carries. */
export interface Machine {
  cn: string;
  label: [string, string];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function signCellCertificate(cellId: string, csrPem: string, waitMs = 30_000): Promise<SignedCertificate> {
  return signMachineCertificate({ cn: cellCommonName(cellId), label: ["afk.dev-squad.com/cell", cellId] }, csrPem, waitMs);
}

/** A Mac's client certificate for the machines hostname (AFK-1931), under a cell's rules: its subject fixed, 48 h. */
export async function signMacCertificate(macId: string, csrPem: string, waitMs = 30_000): Promise<SignedCertificate> {
  return signMachineCertificate({ cn: macCommonName(macId), label: ["afk.dev-squad.com/mac", macId] }, csrPem, waitMs);
}

const CSR_PEM = /-----BEGIN CERTIFICATE REQUEST-----/;

/**
 * A machine's certificate request as an agent's body carries it (AFK-2549):
 * a PEM request, bounded, or none. A P-256 request is under 1 KB, and one
 * from openssl with its parameters written out in full is under 2 KB.
 */
export function certificateRequestOf(v: unknown): string | undefined {
  return typeof v === "string" && v.length <= 16_384 && CSR_PEM.test(v) ? v : undefined;
}

export async function signMachineCertificate(machine: Machine, csrPem: string, waitMs = 30_000): Promise<SignedCertificate> {
  if (!CSR_PEM.test(csrPem)) throw new Error("that is not a PEM certificate request");
  const caDir = process.env.AFK_CELLS_CA_DIR?.trim();
  if (caDir) return signWithOwnCa(machine.cn, csrPem, caDir);
  const k = kube();
  const ns = ownNamespace();
  const issuer = process.env.AFK_CELLS_ISSUER ?? "afk-hub-machines";
  const base = `/apis/cert-manager.io/v1/namespaces/${ns}/certificaterequests`;
  const made = await k.create(base, {
    apiVersion: "cert-manager.io/v1",
    kind: "CertificateRequest",
    metadata: { generateName: `${machine.cn.split(":")[0].replace(/^afk-/, "")}-${machine.label[1].slice(0, 8)}-`, labels: { [machine.label[0]]: machine.label[1] } },
    spec: {
      request: Buffer.from(csrPem).toString("base64"),
      issuerRef: { kind: "Issuer", name: issuer },
      duration: CERT_DURATION,
      usages: ["client auth", "digital signature"],
    },
  });
  const name = String((made.metadata as { name?: string } | undefined)?.name ?? "");
  if (!name) throw new Error("cert-manager named no CertificateRequest");
  try {
    const until = Date.now() + waitMs;
    for (;;) {
      const cr = await k.get(`${base}/${name}`);
      const status = (cr?.status ?? {}) as {
        certificate?: string;
        ca?: string;
        conditions?: { type: string; status: string; reason?: string; message?: string }[];
      };
      const failed = status.conditions?.find(
        (c) => (c.type === "Ready" && c.status === "False" && c.reason === "Failed") || (c.type === "Denied" && c.status === "True"),
      );
      if (failed) throw new Error(`cert-manager refused the certificate: ${failed.message ?? failed.reason}`);
      if (status.certificate) {
        const certificate = Buffer.from(status.certificate, "base64").toString("utf8");
        const cert = new X509Certificate(certificate);
        const cn = /(?:^|\n)CN=([^\n]+)/.exec(cert.subject)?.[1]?.trim();
        if (cn !== machine.cn) {
          throw new Error(`the request's subject must be CN=${machine.cn}, not ${cn ?? "none"}`);
        }
        return {
          certificate,
          ca: status.ca ? Buffer.from(status.ca, "base64").toString("utf8") : "",
          notAfter: new Date(cert.validTo).toISOString(),
        };
      }
      if (Date.now() > until) throw new Error("cert-manager did not sign the certificate in time");
      await sleep(500);
    }
  } finally {
    // Nothing of a request is kept: the certificate went back to the cell.
    await k.remove(`${base}/${name}`).catch(() => {});
  }
}

/** The subject's common name, as `X509Certificate` writes it. */
function commonName(cert: X509Certificate): string | undefined {
  return /(?:^|\n)CN=([^\n]+)/.exec(cert.subject)?.[1]?.trim();
}

/** A machine's certificate signed with a CA this hub holds itself (AFK-1210), by openssl, for client auth alone, for 48 h. */
export async function signWithOwnCa(cn: string, csrPem: string, caDir: string, openssl = "openssl"): Promise<SignedCertificate> {
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-cell-cert-"));
  try {
    const csr = path.join(/*turbopackIgnore: true*/ dir, "cell.csr");
    const ext = path.join(/*turbopackIgnore: true*/ dir, "ext.cnf");
    const out = path.join(/*turbopackIgnore: true*/ dir, "cell.crt");
    writeFileSync(csr, csrPem, { mode: 0o600 });
    writeFileSync(ext, "basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n", { mode: 0o600 });
    // The subject is the request's own; refused below unless it is the cell's.
    const subject = await exec(openssl, ["req", "-in", csr, "-noout", "-subject", "-nameopt", "multiline"], { cwd: tmpdir() }).then((r) => /commonName\s*=\s*(.+)/.exec(r.stdout)?.[1]?.trim());
    if (subject !== cn) throw new Error(`the request's subject must be CN=${cn}, not ${subject ?? "none"}`);
    const hours = parseInt(CERT_DURATION, 10);
    await exec(openssl, [
      "x509", "-req", "-in", csr,
      "-CA", path.join(/*turbopackIgnore: true*/ caDir, "ca.crt"), "-CAkey", path.join(/*turbopackIgnore: true*/ caDir, "ca.key"),
      "-set_serial", `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex")}`,
      "-days", String(Math.max(1, Math.round(hours / 24))),
      "-sha256", "-extfile", ext, "-out", out,
    ], { cwd: tmpdir() });
    const certificate = readFileSync(/*turbopackIgnore: true*/ out, "utf8");
    const cert = new X509Certificate(certificate);
    if (commonName(cert) !== cn) throw new Error(`openssl signed ${commonName(cert) ?? "no subject"}, not ${cn}`);
    return { certificate, ca: readFileSync(path.join(/*turbopackIgnore: true*/ caDir, "ca.crt"), "utf8"), notAfter: new Date(cert.validTo).toISOString() };
  } finally {
    await removeTree(dir);
  }
}
