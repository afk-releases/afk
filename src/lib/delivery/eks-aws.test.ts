import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  accessKeyFrom,
  assumeRole,
  assumeRoleWithWebIdentity,
  CLUSTER,
  CREDENTIALS_ENV,
  describeCluster,
  eksToken,
  presign,
  REGION,
  ROLE_ARN,
  sign,
  signingKey,
  TOKEN_SCRIPT,
  writeEksKubeconfig,
} from "./eks-aws.mjs";

/**
 * Reaching EKS without the AWS CLI (AFK-2146): SigV4 against AWS's own
 * published examples, the requests to STS and EKS, the token kubectl's exec
 * plugin prints, and the kubeconfig. fetch is stood in throughout.
 */

// AWS's example credentials, from the SigV4 test suite and the IAM and S3 guides.
const EXAMPLE = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const AT = new Date("2015-08-30T12:36:00Z");
const sigOf = (h: Record<string, string>) => h.authorization.match(/Signature=([0-9a-f]{64})$/)![1];

describe("SigV4, against AWS's published examples", () => {
  it("derives the signing key of the IAM guide's example", () => {
    expect(signingKey(EXAMPLE.secretAccessKey, "20150830", "us-east-1", "iam").toString("hex")).toBe("c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");
  });

  it("signs the test suite's get-vanilla, get-vanilla-query-order-key-case and post-x-www-form-urlencoded", () => {
    const base = { host: "example.amazonaws.com", region: "us-east-1", service: "service", creds: EXAMPLE, now: AT };
    const vanilla = sign({ ...base, method: "GET" });
    expect(vanilla.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(vanilla).toMatchObject({ "x-amz-date": "20150830T123600Z" });
    expect(vanilla).not.toHaveProperty("host");
    expect(sigOf(sign({ ...base, method: "GET", params: { Param2: "value2", Param1: "value1" } }))).toBe("b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
    expect(sigOf(sign({ ...base, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "Param1=value1" }))).toBe(
      "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
    );
  });

  it("signs the IAM guide's ListUsers", () => {
    const h = sign({ method: "GET", host: "iam.amazonaws.com", params: { Action: "ListUsers", Version: "2010-05-08" }, headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, region: "us-east-1", service: "iam", creds: EXAMPLE, now: AT });
    expect(sigOf(h)).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
  });

  it("presigns the S3 guide's GET of test.txt", () => {
    const url = presign({
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      expires: 86400,
      region: "us-east-1",
      service: "s3",
      creds: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
      now: new Date("2013-05-24T00:00:00Z"),
      payloadHash: "UNSIGNED-PAYLOAD",
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

const SESSION = { accessKeyId: "ASIAEXAMPLESESSION01", secretAccessKey: "xxxxxxxxxxxxxxxxxxxx", sessionToken: "FwoGZXIvYXdzEXAMPLE/token+=" };

describe("an EKS token", () => {
  it("is k8s-aws-v1. and an unpadded base64url presigned GetCallerIdentity on the regional STS, signing x-k8s-aws-id", () => {
    const now = new Date("2026-10-28T09:00:00.123Z");
    const t = eksToken({ cluster: "afk-example", region: "eu-west-2", creds: SESSION, now });
    expect(t.expirationTimestamp).toBe("2026-10-28T09:14:00Z");
    expect(t.token).toMatch(/^k8s-aws-v1\.[A-Za-z0-9_-]+$/);
    const url = Buffer.from(t.token.slice("k8s-aws-v1.".length), "base64url").toString("utf8");
    const q =
      "Action=GetCallerIdentity&Version=2011-06-15&X-Amz-Algorithm=AWS4-HMAC-SHA256" +
      "&X-Amz-Credential=ASIAEXAMPLESESSION01%2F20261028%2Feu-west-2%2Fsts%2Faws4_request&X-Amz-Date=20261028T090000Z&X-Amz-Expires=60" +
      "&X-Amz-Security-Token=FwoGZXIvYXdzEXAMPLE%2Ftoken%2B%3D&X-Amz-SignedHeaders=host%3Bx-k8s-aws-id";
    expect(url.startsWith(`https://sts.eu-west-2.amazonaws.com/?${q}&X-Amz-Signature=`)).toBe(true);
    // The signature, worked out by hand from SigV4's canonical request.
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const canonical = ["GET", "/", q, "host:sts.eu-west-2.amazonaws.com\nx-k8s-aws-id:afk-example\n", "host;x-k8s-aws-id", sha("")].join("\n");
    const toSign = ["AWS4-HMAC-SHA256", "20261028T090000Z", "20261028/eu-west-2/sts/aws4_request", sha(canonical)].join("\n");
    const key = signingKey(SESSION.secretAccessKey, "20261028", "eu-west-2", "sts");
    expect(url.split("&X-Amz-Signature=")[1]).toBe(createHmac("sha256", key).update(toSign).digest("hex"));
  });

  it("is minted fresh each time", () => {
    const a = eksToken({ cluster: "afk-example", region: "eu-west-2", creds: SESSION, now: new Date("2026-10-28T09:00:00Z") });
    const b = eksToken({ cluster: "afk-example", region: "eu-west-2", creds: SESSION, now: new Date("2026-10-28T09:20:00Z") });
    expect(a.token).not.toBe(b.token);
    expect(b.expirationTimestamp).toBe("2026-10-28T09:34:00Z");
  });
});

type Call = { url: string; init: RequestInit };
function standIn(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const hit = Object.entries(answers).find(([k]) => url.includes(k) || String(init.body ?? "").includes(k));
    if (!hit) return new Response("no", { status: 404 });
    return typeof hit[1] === "number" ? new Response("refused", { status: hit[1] }) : new Response(JSON.stringify(hit[1]), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const STS_CREDS = { AccessKeyId: SESSION.accessKeyId, SecretAccessKey: SESSION.secretAccessKey, SessionToken: SESSION.sessionToken, Expiration: 1824800400 };
const ASSUMED = { AssumeRoleResponse: { AssumeRoleResult: { Credentials: STS_CREDS } } };
const CLUSTER_ANSWER = { cluster: { name: "afk-example", status: "ACTIVE", endpoint: "https://ABC123.gr7.eu-west-2.eks.amazonaws.com", certificateAuthority: { data: "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t" } } };
const ROLE = "arn:aws:iam::111111111111:role/afk-deliver";
const headersOf = (c: Call) => c.init.headers as Record<string, string>;

describe("STS and EKS", () => {
  it("assumes the role with a POST signed with the key, for an hour, as the session named", async () => {
    const { f, calls } = standIn({ AssumeRole: ASSUMED });
    const creds = await assumeRole({ roleArn: ROLE, sessionName: "afk-deliver-hub", region: "eu-west-2", key: EXAMPLE, fetch: f, now: AT });
    expect(creds).toEqual({ accessKeyId: SESSION.accessKeyId, secretAccessKey: SESSION.secretAccessKey, sessionToken: SESSION.sessionToken, expiration: "2027-10-29T09:00:00.000Z" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://sts.eu-west-2.amazonaws.com/");
    expect(calls[0].init.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(calls[0].init.body)))).toEqual({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: ROLE,
      RoleSessionName: "afk-deliver-hub",
      DurationSeconds: "3600",
    });
    const h = headersOf(calls[0]);
    expect(h.accept).toBe("application/json");
    expect(h.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20150830\/eu-west-2\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(h).not.toHaveProperty("x-amz-security-token");
  });

  it("reads the cluster with a GET signed for eks as the session, and says a refusal", async () => {
    const { f, calls } = standIn({ "/clusters/afk-example": CLUSTER_ANSWER });
    expect(await describeCluster({ cluster: "afk-example", region: "eu-west-2", creds: SESSION, fetch: f, now: AT })).toEqual({ endpoint: CLUSTER_ANSWER.cluster.endpoint, ca: CLUSTER_ANSWER.cluster.certificateAuthority.data });
    expect(calls[0].url).toBe("https://eks.eu-west-2.amazonaws.com/clusters/afk-example");
    expect(calls[0].init.method).toBe("GET");
    const h = headersOf(calls[0]);
    expect(h["x-amz-security-token"]).toBe(SESSION.sessionToken);
    expect(h.authorization).toMatch(/Credential=ASIAEXAMPLESESSION01\/20150830\/eu-west-2\/eks\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, /);
    await expect(describeCluster({ cluster: "afk-other", region: "eu-west-2", creds: SESSION, fetch: standIn({ "/clusters/afk-other": 403 }).f })).rejects.toThrow(/DescribeCluster of afk-other answered 403/);
    await expect(describeCluster({ cluster: "afk-new", region: "eu-west-2", creds: SESSION, fetch: standIn({ "/clusters/afk-new": { cluster: { status: "CREATING" } } }).f })).rejects.toThrow(/no endpoint or CA yet \(status CREATING\)/);
  });

  it("assumes the role on a web identity token, unsigned", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-eks-wi-"));
    writeFileSync(path.join(dir, "token"), "eyJ.web.identity\n");
    const { f, calls } = standIn({ AssumeRoleWithWebIdentity: { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: STS_CREDS } } } });
    const creds = await assumeRoleWithWebIdentity({ roleArn: ROLE, sessionName: "afk-deliver-hub", region: "eu-west-2", tokenFile: path.join(dir, "token"), fetch: f });
    expect(creds.sessionToken).toBe(SESSION.sessionToken);
    expect(Object.fromEntries(new URLSearchParams(String(calls[0].init.body)))).toMatchObject({ Action: "AssumeRoleWithWebIdentity", RoleArn: ROLE, WebIdentityToken: "eyJ.web.identity" });
    expect(headersOf(calls[0])).not.toHaveProperty("authorization");
  });
});

describe("the kubeconfig and its token plugin", () => {
  it("is one cluster, user and context, named the context, mode 0600, whose plugin prints a fresh ExecCredential", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-eks-kc-"));
    const file = path.join(dir, "config");
    const credsFile = path.join(dir, "creds.json");
    const { f } = standIn({ AssumeRole: ASSUMED, "/clusters/afk-example": CLUSTER_ANSWER });
    await writeEksKubeconfig({ file, credsFile, context: "afk-example", cluster: "afk-example", region: "eu-west-2", roleArn: ROLE, sessionName: "afk-kubectl", key: EXAMPLE, fetch: f });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(credsFile).mode & 0o777).toBe(0o600);
    const kc = JSON.parse(readFileSync(file, "utf8"));
    expect(kc["current-context"]).toBe("afk-example");
    expect(kc.clusters).toEqual([{ name: "afk-example", cluster: { server: CLUSTER_ANSWER.cluster.endpoint, "certificate-authority-data": CLUSTER_ANSWER.cluster.certificateAuthority.data } }]);
    expect(kc.contexts).toEqual([{ name: "afk-example", context: { cluster: "afk-example", user: "afk-example" } }]);
    const exec = kc.users[0].user.exec;
    expect(kc.users).toHaveLength(1);
    expect(exec).toMatchObject({ apiVersion: "client.authentication.k8s.io/v1beta1", command: process.execPath, args: [TOKEN_SCRIPT, "afk-example", "eu-west-2"], env: [{ name: CREDENTIALS_ENV, value: credsFile }] });
    // Nothing secret in the kubeconfig: the session's keys stay in the creds file.
    expect(readFileSync(file, "utf8")).not.toContain(SESSION.secretAccessKey);
    expect(readFileSync(file, "utf8")).not.toContain(SESSION.sessionToken);

    // As kubectl runs it.
    const run = () => JSON.parse(execFileSync(exec.command, exec.args, { env: { PATH: process.env.PATH, NODE_ENV: "test" as const, [CREDENTIALS_ENV]: credsFile }, encoding: "utf8" }));
    const out = run();
    expect(out).toMatchObject({ kind: "ExecCredential", apiVersion: "client.authentication.k8s.io/v1beta1", status: { token: expect.stringMatching(/^k8s-aws-v1\.[A-Za-z0-9_-]+$/) } });
    const left = Date.parse(out.status.expirationTimestamp) - Date.now();
    expect(left).toBeGreaterThan(13 * 60_000);
    expect(left).toBeLessThanOrEqual(14 * 60_000);
    expect(Buffer.from(out.status.token.slice(11), "base64url").toString()).toContain("X-Amz-Security-Token=FwoGZXIvYXdzEXAMPLE%2Ftoken%2B%3D");
  });

  it("the plugin refuses without its file, and on an expired session", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-eks-exp-"));
    const none = spawnSync(process.execPath, [TOKEN_SCRIPT, "afk-example", "eu-west-2"], { env: { PATH: process.env.PATH, NODE_ENV: "test" as const }, encoding: "utf8" });
    expect(none.status).toBe(1);
    expect(none.stderr).toContain(CREDENTIALS_ENV);
    writeFileSync(path.join(dir, "creds.json"), JSON.stringify({ ...SESSION, expiration: "2020-01-01T00:00:00.000Z" }));
    const old = spawnSync(process.execPath, [TOKEN_SCRIPT, "afk-example", "eu-west-2"], { env: { PATH: process.env.PATH, NODE_ENV: "test" as const, [CREDENTIALS_ENV]: path.join(dir, "creds.json") }, encoding: "utf8" });
    expect(old.status).toBe(1);
    expect(old.stderr).toMatch(/expired at 2020-01-01/);
    expect(old.stdout).toBe("");
  });

  it("the sessions' CLI takes its key from a file or stdin alone, and refuses a bad shape before calling AWS", () => {
    const cli = path.join(path.dirname(TOKEN_SCRIPT), "eks-kubeconfig.mjs");
    const go = (args: string[], opts: { env?: Record<string, string>; input?: string } = {}) =>
      spawnSync(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, NODE_ENV: "test" as const, ...opts.env }, encoding: "utf8", input: opts.input });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-eks-cli-"));
    const out = path.join(dir, "config");
    const key = path.join(dir, "key");
    writeFileSync(key, "nothing here");
    const shape = [out, "afk-example", "afk-example", "eu-west-2", ROLE];
    expect(go([]).stderr).toContain("usage:");
    expect(go([out, "afk-example", "afk example", "eu-west-2", ROLE, "--key-file", key]).stderr).toContain("isn't an EKS cluster's name");
    expect(go([out, "afk-example", "afk-example", "europe", ROLE, "--key-file", key]).stderr).toContain("isn't an AWS region");
    expect(go([out, "afk-example", "afk-example", "eu-west-2", "arn:aws:iam::111111111111:user/x", "--key-file", key]).stderr).toContain("isn't an IAM role's ARN");
    // The environment is never read for a key: without --key-file it's the usage.
    const fromEnv = go(shape, { env: { AWS_ACCESS_KEY_ID: "AKIABOGUSKEY00000001", AWS_SECRET_ACCESS_KEY: "xxxxxxxxxxxxxxxxxxxx" } });
    expect(fromEnv.status).toBe(1);
    expect(fromEnv.stderr).toContain("--key-file");
    // A file, or stdin, that holds no key is refused before any call.
    expect(go([...shape, "--key-file", key]).stderr).toContain("holds no access key");
    expect(go([...shape, "--key-file", "-"], { input: '{"aws_access_key_id": ""}' }).stderr).toContain("holds no access key");
    expect(existsSync(out)).toBe(false);
  });
});

describe("a pasted access key (AFK-2146)", () => {
  it("is read from create-access-key's JSON as printed, the flat fields, or the console's CSV, and nothing else", () => {
    const key = { accessKeyId: "AKIABOGUSKEY00000001", secretAccessKey: "xxxxxxxxxxxxxxxxxxxx" };
    expect(accessKeyFrom(JSON.stringify({ AccessKey: { UserName: "u", AccessKeyId: key.accessKeyId, Status: "Active", SecretAccessKey: key.secretAccessKey } }, null, 4))).toEqual(key);
    expect(accessKeyFrom(JSON.stringify({ aws_access_key_id: key.accessKeyId, aws_secret_access_key: key.secretAccessKey }))).toEqual(key);
    expect(accessKeyFrom(`Access key ID,Secret access key\r\n${key.accessKeyId},${key.secretAccessKey}\r\n`)).toEqual(key);
    for (const bad of ["", "{", '{"AccessKey": {"AccessKeyId": "AKIABOGUSKEY00000001"}}', "just text", "Access key ID\nAKIABOGUSKEY00000001"]) expect(accessKeyFrom(bad)).toBeNull();
  });
});

describe("the shapes", () => {
  it("takes role ARNs, regions and cluster names as AWS has them", () => {
    for (const ok of [ROLE, "arn:aws:iam::111111111111:role/path/to/afk-deliver", "arn:aws-us-gov:iam::111111111111:role/x"]) expect(ROLE_ARN.test(ok)).toBe(true);
    for (const bad of ["arn:aws:iam::11111111111:role/x", "arn:aws:iam::111111111111:user/x", "arn:aws:sts::111111111111:assumed-role/x/y", "afk-deliver"]) expect(ROLE_ARN.test(bad)).toBe(false);
    for (const ok of ["eu-west-2", "us-east-1", "ap-southeast-2", "us-gov-west-1", "il-central-1"]) expect(REGION.test(ok)).toBe(true);
    for (const bad of ["cn-north-1", "eu-west", "EU-WEST-2", "eu-west-2a", "eu-west-2.evil.example"]) expect(REGION.test(bad)).toBe(false);
    for (const ok of ["afk-example", "A_1", "x"]) expect(CLUSTER.test(ok)).toBe(true);
    for (const bad of ["-afk", "afk example", "afk.example", "a".repeat(101)]) expect(CLUSTER.test(bad)).toBe(false);
  });
});
