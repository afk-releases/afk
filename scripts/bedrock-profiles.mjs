// Which Anthropic inference profiles and foundation models a Bedrock region
// serves: SigV4 from PROBE_BEDROCK_AWS_CREDENTIALS, or the bearer key.
//   node bedrock-profiles.mjs <region> [inference-profiles|foundation-models]
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const [region = "eu-west-2", what = "inference-profiles"] = process.argv.slice(2);
const host = `bedrock.${region}.amazonaws.com`;
const query = what === "inference-profiles" ? "maxResults=1000&type=SYSTEM_DEFINED" : "byProvider=Anthropic";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s).digest();

let headers = { host };
if (process.env.PROBE_BEDROCK_AWS_CREDENTIALS && !process.env.PROBE_BEARER) {
  const { AccessKeyId, SecretAccessKey, SessionToken } = JSON.parse(readFileSync(process.env.PROBE_BEDROCK_AWS_CREDENTIALS, "utf8")).Credentials;
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const day = amzDate.slice(0, 8);
  headers["x-amz-date"] = amzDate;
  if (SessionToken) headers["x-amz-security-token"] = SessionToken;
  const names = Object.keys(headers).sort();
  const canonical = ["GET", `/${what}`, query, names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), sha("")].join("\n");
  const scope = `${day}/${region}/bedrock/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${SecretAccessKey}`, day), region), "bedrock"), "aws4_request");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${AccessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
} else {
  headers.authorization = `Bearer ${readFileSync(process.env.PROBE_BEDROCK_API_KEY, "utf8").trim()}`;
}
delete headers.host;
const res = await fetch(`https://${host}/${what}?${query}`, { headers });
const body = await res.json();
if (!res.ok) {
  console.log(res.status, JSON.stringify(body));
  process.exit(1);
}
const rows = what === "inference-profiles"
  ? body.inferenceProfileSummaries.filter((p) => p.inferenceProfileId.includes("anthropic")).map((p) => ({ id: p.inferenceProfileId, status: p.status, regions: [...new Set(p.models.map((m) => m.modelArn.split(":")[3]))] }))
  : body.modelSummaries.map((m) => ({ id: m.modelId, inference: m.inferenceTypesSupported, status: m.modelLifecycle?.status }));
console.log(JSON.stringify(rows, null, 1));
