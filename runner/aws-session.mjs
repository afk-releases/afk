// A Bedrock account's `awsCredentialExport` command (AFK-839): STS
// GetSessionToken, signed with the long-term IAM keys in the file named,
// printed as STS's own output. The CLI refuses a Credentials object with no
// SessionToken ("not valid AWS STS output structure") and then retries for
// minutes, so long-term keys cannot be handed over as they are (AFK-838).
// It reads nothing from the environment, so a product's own AWS_*
// credentials can't stand in for the account's. Plain JavaScript beside the
// runner, run by the runner's own node, so a pod needs no AWS CLI.
//   node aws-session.mjs <keys.json> <region>
//
// A keyless account (AFK-1073) assumes its role instead, on an identity
// token afk issues: STS AssumeRoleWithWebIdentity, which is unsigned, with
// the token fetched fresh from afk for this session (`account-token.mjs`),
// or for a call that belongs to no session read from the file afk wrote.
//   node aws-session.mjs --web-identity <role.json> <region>
// where role.json is { RoleArn, RoleSessionName, TokenFile? }.
//
// An account on IAM Roles Anywhere (AFK-2634) trades the certificate afk's
// server holds for it (`cell:hub account:<id>`, only ever for a call that
// belongs to no session: Check's turn) with Roles Anywhere's CreateSession,
// signed with the certificate's own key as its guide has it.
//   node aws-session.mjs --roles-anywhere <trust.json> <region>
// where trust.json is { trustAnchorArn, profileArn, roleArn, certificate, privateKey }.
import { createHash, createHmac, createPrivateKey, sign, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { accountToken } from "./account-token.mjs";

const print = (c) =>
  process.stdout.write(JSON.stringify({ Credentials: { AccessKeyId: c.AccessKeyId, SecretAccessKey: c.SecretAccessKey, SessionToken: c.SessionToken, Expiration: new Date(c.Expiration * 1000).toISOString() } }));

if (process.argv[2] === "--web-identity") {
  const [, roleFile, region = "eu-west-2"] = process.argv.slice(2);
  const role = JSON.parse(readFileSync(roleFile, "utf8"));
  let token;
  try {
    token = role.TokenFile ? readFileSync(role.TokenFile, "utf8").trim() : (await accountToken()).token;
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  const params = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: role.RoleArn,
    RoleSessionName: role.RoleSessionName,
    DurationSeconds: "3600",
    WebIdentityToken: token,
  });
  const res = await fetch(`https://sts.${region}.amazonaws.com/`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    process.stderr.write(`${res.status} ${text}\n`);
    process.exit(1);
  }
  print(JSON.parse(text).AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials);
  process.exit(0);
}

if (process.argv[2] === "--roles-anywhere") {
  const [, trustFile, region = "eu-west-2"] = process.argv.slice(2);
  const t = JSON.parse(readFileSync(trustFile, "utf8"));
  const cert = new X509Certificate(t.certificate);
  const key = createPrivateKey(t.privateKey);
  const algorithm = key.asymmetricKeyType === "ec" ? "AWS4-X509-ECDSA-SHA256" : "AWS4-X509-RSA-SHA256";
  const host = `rolesanywhere.${region}.amazonaws.com`;
  const body = JSON.stringify({ durationSeconds: 3600, profileArn: t.profileArn, roleArn: t.roleArn, trustAnchorArn: t.trustAnchorArn });
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const signed = { "content-type": "application/json", host, "x-amz-date": amzDate, "x-amz-x509": cert.raw.toString("base64") };
  const names = Object.keys(signed).sort();
  const hash = (x) => createHash("sha256").update(x).digest("hex");
  const canonical = ["POST", "/sessions", "", names.map((n) => `${n}:${signed[n]}\n`).join(""), names.join(";"), hash(body)].join("\n");
  const scope = `${amzDate.slice(0, 8)}/${region}/rolesanywhere/aws4_request`;
  const signature = sign("sha256", Buffer.from([algorithm, amzDate, scope, hash(canonical)].join("\n")), key).toString("hex");
  const serial = BigInt(`0x${cert.serialNumber}`).toString(10);
  const res = await fetch(`https://${host}/sessions`, {
    method: "POST",
    headers: {
      "content-type": signed["content-type"],
      "x-amz-date": amzDate,
      "x-amz-x509": signed["x-amz-x509"],
      authorization: `${algorithm} Credential=${serial}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    process.stderr.write(`${res.status} ${text}\n`);
    process.exit(1);
  }
  const c = JSON.parse(text).credentialSet[0].credentials;
  process.stdout.write(JSON.stringify({ Credentials: { AccessKeyId: c.accessKeyId, SecretAccessKey: c.secretAccessKey, SessionToken: c.sessionToken, Expiration: c.expiration } }));
  process.exit(0);
}

const [file, region = "eu-west-2"] = process.argv.slice(2);
const { AccessKeyId, SecretAccessKey } = JSON.parse(readFileSync(file, "utf8")).Credentials;
const host = `sts.${region}.amazonaws.com`;
const query = "Action=GetSessionToken&DurationSeconds=3600&Version=2011-06-15";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s).digest();
const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const day = amzDate.slice(0, 8);
const headers = { accept: "application/json", host, "x-amz-date": amzDate };
const names = Object.keys(headers).sort();
const canonical = ["GET", "/", query, names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), sha("")].join("\n");
const scope = `${day}/${region}/sts/aws4_request`;
const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
const key = hmac(hmac(hmac(hmac(`AWS4${SecretAccessKey}`, day), region), "sts"), "aws4_request");
const authorization = `AWS4-HMAC-SHA256 Credential=${AccessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
const res = await fetch(`https://${host}/?${query}`, { headers: { accept: headers.accept, "x-amz-date": amzDate, authorization } });
const text = await res.text();
if (!res.ok) {
  process.stderr.write(`${res.status} ${text}\n`);
  process.exit(1);
}
print(JSON.parse(text).GetSessionTokenResponse.GetSessionTokenResult.Credentials);
