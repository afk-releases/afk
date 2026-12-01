import { execFileSync } from "node:child_process";
import { createHash, verify, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createSession, refuserOf, RolesAnywhereRefused, serialDecimal, signCreateSession } from "./roles-anywhere";

const dir = mkdtempSync(path.join(tmpdir(), "afk-roles-anywhere-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/** A day's leaf from a CA of the test's own, as the installation's CA issues one: `cell:<cell> account:<account>`. */
function leaf(cn: string, curve = true): { certificate: string; privateKey: string } {
  const name = cn.replace(/\W/g, "");
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-subj", "/CN=afk installation CA", "-days", "30", "-out", "ca.crt");
  if (curve) openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", `${name}.key`);
  else openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", `${name}.key`);
  openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=${cn}`, "-out", `${name}.csr`);
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-out", `${name}.crt`);
  return { certificate: readFileSync(path.join(dir, `${name}.crt`), "utf8"), privateKey: readFileSync(path.join(dir, `${name}.key`), "utf8") };
}

const trust = {
  trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
  profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
  roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
  region: "eu-west-2",
};

/**
 * A stand-in for Roles Anywhere's CreateSession: it checks the request as
 * Roles Anywhere's guide says it is signed, with the certificate's own key,
 * and answers an hour's credentials, or refuses as the stub is told.
 */
function stubRolesAnywhere(answer: { status: number; body: unknown } = { status: 201, body: null }) {
  const seen: { url: string; headers: Record<string, string>; body: string; verified: boolean }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const body = init.body as string;
    const cert = new X509Certificate(Buffer.from(headers["x-amz-x509"], "base64"));
    const auth = /^(AWS4-X509-(?:ECDSA|RSA)-SHA256) Credential=(\d+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(headers.authorization)!;
    const [, algorithm, serial, scope, names, signature] = auth;
    const host = new URL(url).host;
    const all: Record<string, string> = { "content-type": headers["content-type"], host, "x-amz-date": headers["x-amz-date"], "x-amz-x509": headers["x-amz-x509"] };
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const canonical = ["POST", "/sessions", "", names.split(";").map((n) => `${n}:${all[n]}\n`).join(""), names, sha(body)].join("\n");
    const toSign = [algorithm, headers["x-amz-date"], scope, sha(canonical)].join("\n");
    const verified = serial === serialDecimal(cert) && verify("sha256", Buffer.from(toSign), cert.publicKey, Buffer.from(signature, "hex"));
    seen.push({ url, headers, body, verified });
    if (!verified) return new Response(JSON.stringify({ message: "Signature mismatch" }), { status: 403 });
    const reply =
      answer.body ??
      ({ credentialSet: [{ credentials: { accessKeyId: "ASIAROLESANYWHERE", secretAccessKey: "session-secret", sessionToken: "session-token", expiration: "2026-10-30T08:00:00Z" } }] } as const);
    return new Response(JSON.stringify(reply), { status: answer.status });
  }) as unknown as typeof fetch;
  return { doFetch, seen };
}

describe("CreateSession, signed with the certificate's own key (AFK-2634)", () => {
  it("trades an EC certificate for an hour's credentials, signed as Roles Anywhere's guide has it", async () => {
    const held = leaf("cell:hub account:acct-1");
    const { doFetch, seen } = stubRolesAnywhere();
    const secret = await createSession(trust, held.certificate, held.privateKey, doFetch);
    expect(secret).toMatchObject({ accessKeyId: "ASIAROLESANYWHERE", secretAccessKey: "session-secret", sessionToken: "session-token" });
    expect(seen).toHaveLength(1);
    expect(seen[0].verified).toBe(true);
    expect(seen[0].url).toBe("https://rolesanywhere.eu-west-2.amazonaws.com/sessions");
    expect(seen[0].headers.authorization).toMatch(/^AWS4-X509-ECDSA-SHA256 Credential=\d+\/\d{8}\/eu-west-2\/rolesanywhere\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-x509, /);
    expect(JSON.parse(seen[0].body)).toEqual({ durationSeconds: 3600, profileArn: trust.profileArn, roleArn: trust.roleArn, trustAnchorArn: trust.trustAnchorArn });
    // The certificate goes; its key never does.
    expect(JSON.stringify(seen[0])).not.toContain("PRIVATE KEY");
  });

  it("signs with an RSA key under RSA's algorithm", () => {
    const held = leaf("cell:c1 account:acct-1", false);
    const { headers } = signCreateSession(held.certificate, held.privateKey, "eu-west-2", "{}");
    expect(headers.authorization.startsWith("AWS4-X509-RSA-SHA256 ")).toBe(true);
  });

  it("names which part of the account's trust refused, in Roles Anywhere's own words", async () => {
    const held = leaf("cell:c2 account:acct-1");
    for (const [message, refuser] of [
      ["Untrusted signing certificate", "anchor"],
      ["Trust anchor is disabled", "anchor"],
      ["Profile is disabled", "profile"],
      ["Unable to assume role for arn:aws:iam::123456789012:role/afk-bedrock", "role"],
      ["Something else", null],
    ] as const) {
      const { doFetch } = stubRolesAnywhere({ status: 403, body: { message } });
      const refusal = await createSession(trust, held.certificate, held.privateKey, doFetch).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(RolesAnywhereRefused);
      expect((refusal as RolesAnywhereRefused).refuser).toBe(refuser);
      expect((refusal as RolesAnywhereRefused).message).toBe(message);
    }
    expect(refuserOf("AccessDeniedException: profile mismatch")).toBe("profile");
  });
});

describe("Check's CLI turn's own trade, `aws-session.mjs --roles-anywhere` (AFK-2634)", () => {
  it("signs CreateSession as the server does, and prints STS's shape for awsCredentialExport", () => {
    const held = leaf("cell:hub account:acct-2");
    const trustFile = path.join(dir, "trust.json");
    writeFileSync(trustFile, JSON.stringify({ ...trust, ...held }), { mode: 0o600 });
    // A preload stands in for Roles Anywhere: it checks the signature with the certificate's public key, as the stub above does.
    const preload = path.join(dir, "stub.mjs");
    writeFileSync(
      preload,
      `import { createHash, verify, X509Certificate } from "node:crypto";
globalThis.fetch = async (url, init) => {
  const h = init.headers;
  const cert = new X509Certificate(Buffer.from(h["x-amz-x509"], "base64"));
  const [, alg, serial, scope, names, sig] = /^(\\S+) Credential=(\\d+)\\/([^,]+), SignedHeaders=([^,]+), Signature=(\\w+)$/.exec(h.authorization);
  const all = { "content-type": h["content-type"], host: new URL(url).host, "x-amz-date": h["x-amz-date"], "x-amz-x509": h["x-amz-x509"] };
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const canonical = ["POST", "/sessions", "", names.split(";").map((n) => n + ":" + all[n] + "\\n").join(""), names, sha(init.body)].join("\\n");
  const ok = serial === BigInt("0x" + cert.serialNumber).toString(10) && verify("sha256", Buffer.from([alg, h["x-amz-date"], scope, sha(canonical)].join("\\n")), cert.publicKey, Buffer.from(sig, "hex"));
  if (!ok || url !== "https://rolesanywhere.eu-west-2.amazonaws.com/sessions") return new Response("{}", { status: 403 });
  return new Response(JSON.stringify({ credentialSet: [{ credentials: { accessKeyId: "ASIACLI", secretAccessKey: "s", sessionToken: "t", expiration: "2026-10-30T08:00:00Z" } }] }), { status: 201 });
};`,
    );
    const out = execFileSync(process.execPath, ["--import", preload, path.join(process.cwd(), "runner", "aws-session.mjs"), "--roles-anywhere", trustFile, "eu-west-2"], {
      encoding: "utf8",
    });
    expect(JSON.parse(out)).toEqual({ Credentials: { AccessKeyId: "ASIACLI", SecretAccessKey: "s", SessionToken: "t", Expiration: "2026-10-30T08:00:00Z" } });
  });
});
