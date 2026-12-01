import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/**
 * The CA a Kiro call on a sign-in mints for itself (AFK-8031, the Security
 * lead's term 7.1 of plan 0b0fe3c7): an ECDSA P-256 key made in memory, never
 * written, logged or reused, and a certificate that lasts for the call alone
 * and is name-constrained to exactly the account's two hosts. Its leaves, one
 * a host, are what `kiro-fence.ts` ends kiro-cli's TLS with.
 *
 * afk has no X.509 library, and openssl takes a key only from a file, which
 * 7.1 bars, so the certificates are written here in DER: v3, the CA with
 * basicConstraints, keyUsage keyCertSign, a subject key id and its name
 * constraints all critical where they must be, a leaf with its SAN, serverAuth
 * and the CA's key id, so rustls (kiro-cli) and OpenSSL's strict checks both
 * take them.
 */

/** How long a call's CA and its leaves last: a call holds its place two minutes at most (`ONE_TURN_BOUND_MS`). */
export const CALL_CA_LIFE_MS = 10 * 60_000;
/** How far back a certificate starts, for a clock a little behind the hub's. */
const SKEW_MS = 60_000;

export interface CallCa {
  /** The CA's certificate, PEM: the one CA the call's bundle adds to the system roots. */
  certPem: string;
  /** The leaf for one of the CA's hosts, minted once and kept for the call; throws for any other name. */
  leaf(host: string): { certPem: string; key: KeyObject };
}

/** A CA for one call, for exactly `hosts`. Nothing of it outlives the object. */
export function mintCallCa(hosts: string[], now: number = Date.now(), lifeMs: number = CALL_CA_LIFE_MS): CallCa {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ca = caCertificate(privateKey, publicKey, hosts, now, lifeMs);
  const leaves = new Map<string, { certPem: string; key: KeyObject }>();
  return {
    certPem: ca.pem,
    leaf(host) {
      if (!hosts.includes(host)) throw new Error("the call's CA signs only its own hosts");
      let held = leaves.get(host);
      if (!held) {
        const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
        held = { certPem: leafCertificate({ key: privateKey, publicKey, name: ca.name }, pair.publicKey, host, now, lifeMs), key: pair.privateKey };
        leaves.set(host, held);
      }
      return held;
    },
  };
}

/** What signs a leaf: the CA's key, its public key and the name its certificate gives it. */
export interface Issuer {
  key: KeyObject;
  publicKey: KeyObject;
  name: Buffer;
}

/** A CA's certificate, PEM, name-constrained to `hosts` and no IP address, with the name its leaves give as issuer. */
export function caCertificate(caKey: KeyObject, caPublic: KeyObject, hosts: string[], now: number, lifeMs: number): { pem: string; name: Buffer } {
  const spki = spkiOf(caPublic);
  const ski = keyId(spki);
  const name = nameOf(`afk kiro-fence call ${randomBytes(6).toString("hex")}`);
  const ipv4All = Buffer.alloc(8);
  const ipv6All = Buffer.alloc(32);
  const extensions = [
    extension(OID.basicConstraints, true, seq(bool(true), int(Buffer.from([0])))),
    // keyCertSign and cRLSign, bits 5 and 6.
    extension(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1)),
    extension(OID.subjectKeyId, false, octet(ski)),
    extension(
      OID.nameConstraints,
      true,
      seq(
        tlv(0xa0, Buffer.concat(hosts.map((h) => seq(tlv(0x82, Buffer.from(h, "ascii")))))),
        tlv(0xa1, Buffer.concat([seq(tlv(0x87, ipv4All)), seq(tlv(0x87, ipv6All))])),
      ),
    ),
  ];
  return { pem: signed(caKey, tbs(name, name, spki, now, lifeMs, extensions)), name };
}

/** A leaf for `host`, PEM, signed by `issuer`. */
export function leafCertificate(issuer: Issuer, leafPublic: KeyObject, host: string, now: number, lifeMs: number): string {
  const spki = spkiOf(leafPublic);
  const extensions = [
    extension(OID.basicConstraints, true, seq()),
    // digitalSignature, bit 0.
    extension(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7)),
    extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
    extension(OID.subjectAltName, false, seq(tlv(0x82, Buffer.from(host, "ascii")))),
    extension(OID.authorityKeyId, false, seq(tlv(0x80, keyId(spkiOf(issuer.publicKey))))),
    extension(OID.subjectKeyId, false, octet(keyId(spki))),
  ];
  return signed(issuer.key, tbs(issuer.name, nameOf(host), spki, now, lifeMs, extensions));
}

// ---------------------------------------------------------------------------
// DER.

const OID = {
  ecdsaSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
  subjectKeyId: "2.5.29.14",
  keyUsage: "2.5.29.15",
  subjectAltName: "2.5.29.17",
  basicConstraints: "2.5.29.19",
  nameConstraints: "2.5.29.30",
  authorityKeyId: "2.5.29.35",
  extKeyUsage: "2.5.29.37",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

function tlv(tag: number, content: Buffer): Buffer {
  const n = content.length;
  let len: Buffer;
  if (n < 0x80) len = Buffer.from([n]);
  else {
    const bytes: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
    len = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), len, content]);
}
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octet = (b: Buffer) => tlv(0x04, b);
const bitString = (b: Buffer, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));
/** A non-negative INTEGER from its big-endian bytes. */
function int(b: Buffer): Buffer {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0 && b[i + 1] < 0x80) i++;
  const v = b.subarray(i);
  return tlv(0x02, v[0] >= 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
}
function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * a + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
function utcTime(ms: number): Buffer {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return tlv(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, "ascii"));
}
const nameOf = (cn: string) => seq(set(seq(oid(OID.commonName), tlv(0x0c, Buffer.from(cn, "utf8")))));
const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octet(value));
const algorithm = () => seq(oid(OID.ecdsaSha256));
const spkiOf = (k: KeyObject) => k.export({ type: "spki", format: "der" });

/** The key id of a P-256 public key: SHA-1 of its subjectPublicKey bits, as RFC 5280 4.2.1.2's first method. */
function keyId(spki: Buffer): Buffer {
  // A P-256 SPKI ends in its BIT STRING: 03 42 00, then the 65-byte point.
  if (spki.length < 68 || spki[spki.length - 68] !== 0x03 || spki[spki.length - 67] !== 0x42 || spki[spki.length - 66] !== 0x00) throw new Error("a call's keys are P-256");
  return createHash("sha1").update(spki.subarray(spki.length - 65)).digest();
}

function tbs(issuer: Buffer, subject: Buffer, spki: Buffer, now: number, lifeMs: number, extensions: Buffer[]): Buffer {
  return seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    algorithm(),
    issuer,
    seq(utcTime(now - SKEW_MS), utcTime(now + lifeMs)),
    subject,
    spki,
    tlv(0xa3, seq(...extensions)),
  );
}

function signed(key: KeyObject, body: Buffer): string {
  const der = seq(body, algorithm(), bitString(sign("sha256", body, key)));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`;
}
