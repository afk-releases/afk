// Reaching an EKS cluster without the AWS CLI (AFK-2146): the core the
// board's helm targets (eks.ts), the token plugin (scripts/eks-token.mjs)
// and the sessions' own CLI (scripts/eks-kubeconfig.mjs) share.
// Plain JavaScript with no dependencies, since kubectl runs the token plugin
// by node alone, outside any bundle.
//
// - STS AssumeRole, SigV4-signed with an IAM key, or AssumeRoleWithWebIdentity
//   (unsigned) on a projected token, for an afk running in a cluster AWS trusts.
// - EKS DescribeCluster, for the endpoint and CA.
// - A kubeconfig of one cluster, one user and one context, whose user is an
//   exec plugin: node running eks-token.mjs, which reads the session's
//   credentials from a mode-0600 file whose path is in its env, and prints a
//   fresh EKS token on every call.
import { createHash, createHmac } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The token plugin, in the repo's scripts/, for the CLI run from a checkout. */
export const TOKEN_SCRIPT = path.join(/*turbopackIgnore: true*/ path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "eks-token.mjs");
/** The exec env variable naming the credentials file. */
export const CREDENTIALS_ENV = "AFK_EKS_CREDENTIALS";

export const ROLE_ARN = /^arn:aws(?:-us-gov)?:iam::\d{12}:role\/(?:[\w+=,.@-]+\/)*[\w+=,.@-]{1,64}$/;
/** An AWS region's shape, in the partitions whose hosts end amazonaws.com. */
export const REGION = /^(?!cn-)(?:[a-z]{2}|us-gov)-[a-z]+-\d{1,2}$/;
/** An EKS cluster's name, as EKS has it. */
export const CLUSTER = /^[0-9A-Za-z][A-Za-z0-9_-]{0,99}$/;

/**
 * An IAM access key from what a person pastes (AFK-2146): `aws iam
 * create-access-key`'s JSON as it prints it, an object with
 * aws_access_key_id and aws_secret_access_key, or the CSV AWS's console
 * downloads for a new key. Null where the text holds none.
 */
export function accessKeyFrom(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("{")) {
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      return null;
    }
    const k = j && typeof j.AccessKey === "object" && j.AccessKey ? j.AccessKey : j;
    const accessKeyId = String(k.AccessKeyId ?? k.aws_access_key_id ?? "").trim();
    const secretAccessKey = String(k.SecretAccessKey ?? k.aws_secret_access_key ?? "").trim();
    return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : null;
  }
  const rows = raw.split(/\r?\n/).map((l) => l.split(",").map((c) => c.trim()));
  const head = rows[0].map((c) => c.toLowerCase());
  const id = head.indexOf("access key id");
  const secret = head.indexOf("secret access key");
  return id >= 0 && secret >= 0 && rows[1]?.[id] && rows[1]?.[secret] ? { accessKeyId: rows[1][id], secretAccessKey: rows[1][secret] } : null;
}

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s, "utf8").digest();
/** RFC 3986's encoding, as SigV4 wants each query name and value. */
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const amzDateOf = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const canonicalQuery = (params) =>
  Object.entries(params)
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

/** SigV4's signing key: AWS's published example derives c4afb1cc… for 20150830/us-east-1/iam. */
export function signingKey(secretAccessKey, day, region, service) {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), "aws4_request");
}

function signature({ method, path: p, query, headers, payloadHash, amzDate, region, service, secretAccessKey }) {
  const names = Object.keys(headers).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")]));
  const canonical = [method, p, query, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  return { scope, signed: names.join(";"), signature: createHmac("sha256", signingKey(secretAccessKey, day, region, service)).update(toSign, "utf8").digest("hex") };
}

/**
 * SigV4 for one request: the headers to send, `authorization` among them.
 * `headers` are the ones signed, `host` with them; the session token, where
 * there is one, is signed as x-amz-security-token.
 */
export function sign({ method, host, path: p = "/", params = {}, headers = {}, body = "", region, service, creds, now = new Date() }) {
  const amzDate = amzDateOf(now);
  const signedHeaders = { ...headers, host, "x-amz-date": amzDate, ...(creds.sessionToken ? { "x-amz-security-token": creds.sessionToken } : {}) };
  const s = signature({ method, path: p, query: canonicalQuery(params), headers: signedHeaders, payloadHash: sha256(body), amzDate, region, service, secretAccessKey: creds.secretAccessKey });
  const { host: _host, ...out } = signedHeaders;
  return { ...out, authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${s.scope}, SignedHeaders=${s.signed}, Signature=${s.signature}` };
}

/**
 * A presigned GET URL: the signature in the query, over `headers` and host.
 * The payload is the empty one's hash, as STS has it; S3 signs UNSIGNED-PAYLOAD.
 */
export function presign({ host, path: p = "/", params = {}, headers = {}, expires, region, service, creds, now = new Date(), payloadHash = sha256("") }) {
  const amzDate = amzDateOf(now);
  const signedNames = ["host", ...Object.keys(headers).map((n) => n.toLowerCase())].sort().join(";");
  const query = {
    ...params,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${creds.accessKeyId}/${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    ...(creds.sessionToken ? { "X-Amz-Security-Token": creds.sessionToken } : {}),
    "X-Amz-SignedHeaders": signedNames,
  };
  const q = canonicalQuery(query);
  const s = signature({ method: "GET", path: p, query: q, headers: { ...headers, host }, payloadHash, amzDate, region, service, secretAccessKey: creds.secretAccessKey });
  return `https://${host}${p}?${q}&X-Amz-Signature=${s.signature}`;
}

/** How long a token is good for before kubectl asks again: EKS takes one for 15 minutes. */
export const TOKEN_LIFE_MS = 14 * 60_000;

/**
 * An EKS bearer token, as aws-iam-authenticator makes one: `k8s-aws-v1.`
 * and the base64url, unpadded, of a presigned STS GetCallerIdentity URL
 * signing `x-k8s-aws-id: <cluster>`.
 */
export function eksToken({ cluster, region, creds, now = new Date() }) {
  const url = presign({
    host: `sts.${region}.amazonaws.com`,
    params: { Action: "GetCallerIdentity", Version: "2011-06-15" },
    headers: { "x-k8s-aws-id": cluster },
    expires: 60,
    region,
    service: "sts",
    creds,
    now,
  });
  return {
    token: `k8s-aws-v1.${Buffer.from(url, "utf8").toString("base64url")}`,
    expirationTimestamp: new Date(now.getTime() + TOKEN_LIFE_MS).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

/** What kubectl's exec plugin prints. */
export function execCredential(token) {
  return { kind: "ExecCredential", apiVersion: "client.authentication.k8s.io/v1beta1", spec: {}, status: token };
}

async function answer(res, what) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} answered ${res.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

function credsOf(c) {
  const exp = typeof c.Expiration === "number" ? new Date(c.Expiration * 1000) : new Date(c.Expiration);
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: exp.toISOString() };
}

const FORM = "application/x-www-form-urlencoded; charset=utf-8";
const formOf = (params) => Object.entries(params).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");

/** STS AssumeRole, signed with `key`, for an hour. */
export async function assumeRole({ roleArn, sessionName, region, key, fetch: f = fetch, now = new Date() }) {
  const host = `sts.${region}.amazonaws.com`;
  const body = formOf({ Action: "AssumeRole", Version: "2011-06-15", RoleArn: roleArn, RoleSessionName: sessionName, DurationSeconds: "3600" });
  const headers = sign({ method: "POST", host, headers: { "content-type": FORM }, body, region, service: "sts", creds: key, now });
  const res = await f(`https://${host}/`, { method: "POST", headers: { ...headers, accept: "application/json" }, body });
  return credsOf((await answer(res, `STS AssumeRole of ${roleArn}`)).AssumeRoleResponse.AssumeRoleResult.Credentials);
}

/** STS AssumeRoleWithWebIdentity, unsigned, on the token in `tokenFile`. */
export async function assumeRoleWithWebIdentity({ roleArn, sessionName, region, tokenFile, fetch: f = fetch }) {
  const body = formOf({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: roleArn,
    RoleSessionName: sessionName,
    DurationSeconds: "3600",
    WebIdentityToken: readFileSync(/*turbopackIgnore: true*/ tokenFile, "utf8").trim(),
  });
  const res = await f(`https://sts.${region}.amazonaws.com/`, { method: "POST", headers: { accept: "application/json", "content-type": FORM }, body });
  return credsOf((await answer(res, `STS AssumeRoleWithWebIdentity of ${roleArn}`)).AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials);
}

/** EKS DescribeCluster: the API server's endpoint and its CA, base64 PEM. */
export async function describeCluster({ cluster, region, creds, fetch: f = fetch, now = new Date() }) {
  const host = `eks.${region}.amazonaws.com`;
  const p = `/clusters/${cluster}`;
  const headers = sign({ method: "GET", host, path: p, region, service: "eks", creds, now });
  const res = await f(`https://${host}${p}`, { method: "GET", headers: { ...headers, accept: "application/json" } });
  const c = (await answer(res, `EKS DescribeCluster of ${cluster}`)).cluster;
  if (!c?.endpoint || !c?.certificateAuthority?.data) throw new Error(`EKS cluster ${cluster} has no endpoint or CA yet (status ${c?.status ?? "unknown"})`);
  return { endpoint: c.endpoint, ca: c.certificateAuthority.data };
}

/**
 * The kubeconfig, as JSON (which is YAML): one cluster, one user, one
 * context named `context`. The user runs node on the token plugin, which
 * reads the credentials from `credsFile`, named in its env.
 */
export function kubeconfigFor({ context, cluster, region, endpoint, ca, credsFile, node = process.execPath, tokenScript = TOKEN_SCRIPT }) {
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name: context, cluster: { server: endpoint, "certificate-authority-data": ca } }],
    users: [
      {
        name: context,
        user: {
          exec: {
            apiVersion: "client.authentication.k8s.io/v1beta1",
            command: node,
            args: [tokenScript, cluster, region],
            env: [{ name: CREDENTIALS_ENV, value: credsFile }],
            interactiveMode: "Never",
            provideClusterInfo: false,
          },
        },
      },
    ],
    contexts: [{ name: context, context: { cluster: context, user: context } }],
    "current-context": context,
  };
}

/**
 * Assume the role, read the cluster, and write the kubeconfig to `file` and
 * the session's credentials to `credsFile`, both mode 0600. `key` signs
 * AssumeRole; where it is null, `webIdentityTokenFile` is the source.
 */
export async function writeEksKubeconfig({ file, credsFile, context, cluster, region, roleArn, sessionName, key, webIdentityTokenFile = "", fetch: f = fetch, now = new Date(), node = process.execPath, tokenScript = TOKEN_SCRIPT }) {
  const creds = key
    ? await assumeRole({ roleArn, sessionName, region, key, fetch: f, now })
    : await assumeRoleWithWebIdentity({ roleArn, sessionName, region, tokenFile: webIdentityTokenFile, fetch: f });
  const { endpoint, ca } = await describeCluster({ cluster, region, creds, fetch: f, now });
  // A file that is there already keeps its mode through a write, so each is set after.
  writeFileSync(credsFile, JSON.stringify(creds), { mode: 0o600 });
  chmodSync(credsFile, 0o600);
  writeFileSync(file, `${JSON.stringify(kubeconfigFor({ context, cluster, region, endpoint, ca, credsFile, node, tokenScript }), null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { endpoint, expiration: creds.expiration };
}
