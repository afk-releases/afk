/**
 * What OpenBao's PKI (2.7.1, `builtin/logical/pki/cert_util.go`) refuses in
 * an issue request before the role reads the common name (AFK-11351):
 * unless the request sets `exclude_cn_from_sans`, it runs the common name
 * through IDNA's `ToASCII` with `VerifyDNSLength`, to copy it into a DNS SAN,
 * and answers 400 with the error when that fails. Each dot-separated label
 * must be 1 to 63 bytes and the whole name at most 253. Null where the
 * request passes that step.
 */
export function openBaoIssueRefusal(body: { common_name?: unknown; exclude_cn_from_sans?: unknown }): string | null {
  const cn = String(body.common_name ?? "");
  if (!copiedToSans(cn, body.exclude_cn_from_sans === true)) return null;
  return passesDnsLength(cn) ? null : `idna: invalid label "${cn}"`;
}

/** Whether OpenBao tries to copy the common name into a DNS SAN: not an email, and not excluded. */
function copiedToSans(cn: string, excluded: boolean): boolean {
  if (excluded) return false;
  return cn !== "" && !cn.includes("@");
}

/** IDNA's `VerifyDNSLength`: at most 253 characters, each label 1 to 63 bytes. */
function passesDnsLength(name: string): boolean {
  if (name.length > 253) return false;
  return name.replace(/\.$/, "").split(".").every(labelFits);
}

function labelFits(label: string): boolean {
  const bytes = Buffer.byteLength(label);
  return bytes > 0 && bytes <= 63;
}
