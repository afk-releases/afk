import { X509Certificate } from "node:crypto";
import { mintCellJwt } from "../cells/openbao-jwt";
import { holdRolesAnywhereCertificate, hubRolesAnywhereCertificate, type HeldCertificate } from "../roles-anywhere-held";
import { cellsOpenBao, cellsOpenBaoText } from "./writer";

/**
 * The installation's CA for Bedrock through IAM Roles Anywhere (AFK-2634):
 * OpenBao's PKI mount `pki-gateway/`, which `deploy/hub/openbao/cells.py`
 * makes, with a root whose key was generated inside it and is never
 * exported. Nothing here asks for the key: only the CA's certificate, which
 * is public, and a leaf's own key, which OpenBao generates for each issue.
 *
 * afk's server issues each certificate through jwt-cells' role
 * `gateway-pki`, whose JWT names the cell, and the PKI role issues only the
 * subject `cell:<that cell> account:<anything>`: a gateway's for the cell
 * whose gateway signs, `hub` for Check's own calls. A certificate lasts a
 * day, and is renewed once a third of it is left.
 *
 * Each issue sets `exclude_cn_from_sans` (AFK-11351). Without it, OpenBao
 * runs the common name through IDNA's DNS length check to copy it into a DNS
 * SAN, and refuses with `idna: invalid label` a subject that is one label of
 * more than 63 characters, as every cell's is with a UUID id. A subject with
 * a colon and a space never matches OpenBao's hostname pattern, so it never
 * became a SAN: the certificates are the same either way, and the role still
 * holds the common name to its own cell's.
 */

export const PKI_MOUNT = "pki-gateway";
export const PKI_ROLE = "gateway";
/** A certificate is issued again once this much of its day is left. */
export const RENEW_WITHIN_MS = 8 * 3600_000;

/** The subject a certificate names: its cell (or `hub`) and its account. */
export function rolesAnywhereSubject(cell: string, accountId: string): string {
  return `cell:${cell} account:${accountId}`;
}

/** Whether a certificate lapsing at `notAfter` is due its renewal. */
export function dueRenewal(notAfter: string | undefined, now = Date.now()): boolean {
  return !notAfter || Date.parse(notAfter) - now < RENEW_WITHIN_MS;
}

/** A day's certificate for one cell's gateway (or `hub`) and one account, with its own key. */
export async function issueRolesAnywhereCertificate(cell: string, clientId: string, accountId: string): Promise<HeldCertificate> {
  const { jwt } = mintCellJwt(cell, clientId, "gateway-pki");
  const login = await cellsOpenBao("POST", "auth/jwt-cells/login", null, { role: "gateway-pki", jwt });
  const token = String(login.auth?.client_token ?? "");
  if (!token) throw new Error("the hub's OpenBao gave no token for the installation's CA");
  try {
    const issued = await cellsOpenBao("POST", `${PKI_MOUNT}/issue/${PKI_ROLE}`, token, {
      common_name: rolesAnywhereSubject(cell, accountId),
      exclude_cn_from_sans: true,
      ttl: "24h",
      format: "pem",
      private_key_format: "pkcs8",
    });
    const certificate = String(issued.data?.certificate ?? "");
    const privateKey = String(issued.data?.private_key ?? "");
    if (!certificate || !privateKey) throw new Error("the installation's CA issued no certificate");
    return { certificate, privateKey, notAfter: new Date(new X509Certificate(certificate).validTo).toISOString() };
  } finally {
    await cellsOpenBao("POST", "auth/token/revoke-self", token).catch(() => {});
  }
}

/** The certificate afk's server signs Check's calls with for an account, issued where it holds none with an hour left. */
export async function hubCertificate(accountId: string): Promise<HeldCertificate> {
  const held = hubRolesAnywhereCertificate(accountId);
  if (held && !dueRenewal(held.notAfter)) return held;
  const issued = await issueRolesAnywhereCertificate("hub", "hub", accountId);
  holdRolesAnywhereCertificate(accountId, issued);
  return issued;
}

/** The installation's CA certificate, PEM, for an AWS account's trust anchor. Null where this hub's OpenBao has none. */
export async function installationCaCertificate(): Promise<string | null> {
  const pem = (await cellsOpenBaoText(`${PKI_MOUNT}/ca/pem`))?.trim();
  return pem && pem.includes("BEGIN CERTIFICATE") ? `${pem}\n` : null;
}
