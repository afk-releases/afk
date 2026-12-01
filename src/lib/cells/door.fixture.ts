import { createECDH, createHash, createPrivateKey, type KeyObject } from "node:crypto";

/**
 * The door's certificate request and renewal, as both agents must write them
 * (AFK-1931, AFK-2549). The Mac agent may only take afk's types, so its door
 * code is a copy of the cell agent's, and neither agent's checks read the
 * other's files: each agent's test holds its own copy to these answers.
 */

/** A P-256 key made from a fixed seed, so a request's info is the same bytes at every run. No key is kept. */
export function doorKey(): KeyObject {
  const d = createHash("sha256").update("afk door fixture").digest();
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const b64 = (b: Buffer) => b.toString("base64url");
  return createPrivateKey({ key: { kty: "EC", crv: "P-256", d: b64(d), x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)) }, format: "jwk" });
}

export const DOOR_CN = "afk-mac:m-1";

/** A PKCS#10 request's CertificationRequestInfo, as hex: everything but its signature, which ECDSA randomises. */
export function requestInfo(pem: string): string {
  const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");
  const lengthAt = (at: number): [number, number] => {
    const b = der[at + 1];
    if (b < 0x80) return [b, 2];
    const n = b & 0x7f;
    return [der.subarray(at + 2, at + 2 + n).reduce((v, x) => v * 256 + x, 0), 2 + n];
  };
  const [, outer] = lengthAt(0);
  const [len, head] = lengthAt(outer);
  return der.subarray(outer, outer + head + len).toString("hex");
}

/** `requestInfo` of the request for {@link DOOR_CN} with {@link doorKey}. */
export const DOOR_REQUEST_INFO = "307802010030163114301206035504030c0b61666b2d6d61633a6d2d313059301306072a8648ce3d020106082a8648ce3d03010703420004a783a5ed40a128729cea2a8be6001776802663846158ab74392ddf166e511990402c71f5d48dd2cd716035637a8f94d10a7969a94c4c6bddbeb67f00eb6e65ada000";

/** When a 48 h certificate is renewed, hour by hour: once a third of its life is left, and lapsed at its end. */
export const RENEW_FROM = "2026-10-23T00:00:00.000Z";
export const RENEW_TO = "2026-10-25T00:00:00.000Z";
export function renewAnswers(renewDue: (from: string, to: string, now: number) => string): string[] {
  return Array.from({ length: 52 }, (_, i) => renewDue(RENEW_FROM, RENEW_TO, Date.parse(RENEW_FROM) + (i - 1) * 3_600_000 + 59_000));
}
export const RENEW_ANSWERS: string[] = [...Array(33).fill("ok"), ...Array(16).fill("renew"), ...Array(3).fill("lapsed")];
