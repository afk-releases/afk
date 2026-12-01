// awsCredentialExport's command: STS GetSessionToken, signed with the
// long-term keys in the file named, printed as STS's own output. The CLI
// refuses a Credentials object without a SessionToken, so long-term keys
// cannot be handed over as they are.
//   node sts-session.mjs <credentials.json> [region]
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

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
const c = JSON.parse(text).GetSessionTokenResponse.GetSessionTokenResult.Credentials;
process.stdout.write(JSON.stringify({ Credentials: { AccessKeyId: c.AccessKeyId, SecretAccessKey: c.SecretAccessKey, SessionToken: c.SessionToken, Expiration: new Date(c.Expiration * 1000).toISOString() } }));
