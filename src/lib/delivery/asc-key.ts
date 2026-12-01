/**
 * App Store Connect's key, from a delivery secret: fields `keyId`, `issuerId`
 * and `p8`, or one line as a client's ask had it pasted (the key id, the issuer id,
 * then the .p8's text with its line breaks stripped), kept as `value`.
 * Apart from `mac-service/signing.ts`, so App Store Connect's API reads it
 * without loading the Mac service (AFK-8853).
 */
export function readAscKey(held: Record<string, string>, where: string): { keyId: string; issuerId: string; p8: string } {
  if (held.keyId && held.issuerId && held.p8) return { keyId: held.keyId, issuerId: held.issuerId, p8: held.p8 };
  const line = (held.value ?? "").trim();
  const m = /^([A-Z0-9]{8,12})\s+([0-9a-f-]{36})\s+([\s\S]+)$/i.exec(line);
  if (!m) throw new Error(`${where} is not an App Store Connect key: it needs its key id, its issuer id and the .p8`);
  const body = m[3].replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return { keyId: m[1].toUpperCase(), issuerId: m[2].toLowerCase(), p8: `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n` };
}
