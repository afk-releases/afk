import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "../domain/releases";

/**
 * A helm target on EKS (AFK-2146): its credential an IAM key, or afk's own
 * web identity, and at each run a kubeconfig written from STS and EKS as
 * they answer now, removed when the run ends. fetch is stood in, and kubectl
 * is a script that says what it was handed.
 */

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { kubeAs } = await import("./exec");
const { EKS_TOKEN_SCRIPT } = await import("./eks");
const { describeTarget, helmTargetSchema, targetProblem, targetWhere } = await import("./targets");

const ROLE = "arn:aws:iam::111111111111:role/afk-deliver";
const EKS = { cluster: "afk-example", region: "eu-west-2", roleArn: ROLE };
const CREDS = { AccessKeyId: "ASIAEXAMPLESESSION01", SecretAccessKey: "xxxxxxxxxxxxxxxxxxxx", SessionToken: "FwoGZXIvYXdzEXAMPLE", Expiration: 1824800400 };
const CLUSTER = { cluster: { status: "ACTIVE", endpoint: "https://ABC123.gr7.eu-west-2.eks.amazonaws.com", certificateAuthority: { data: "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t" } } };

/** fetch as STS and EKS, recording each call. */
function standInAws() {
  const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = String(init.body ?? "");
    calls.push({ url, body, headers: init.headers as Record<string, string> });
    const action = new URLSearchParams(body).get("Action");
    if (action === "AssumeRole") return new Response(JSON.stringify({ AssumeRoleResponse: { AssumeRoleResult: { Credentials: CREDS } } }));
    if (action === "AssumeRoleWithWebIdentity") return new Response(JSON.stringify({ AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: CREDS } } }));
    if (url.endsWith("/clusters/afk-example")) return new Response(JSON.stringify(CLUSTER));
    return new Response("unknown", { status: 400 });
  });
  return calls;
}

function secretFile(fields: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-eks-secret-"));
  writeFileSync(path.join(dir, "aws.json"), JSON.stringify(fields), { mode: 0o600 });
  return path.join(dir, "aws.json");
}

/** kubectl that prints its arguments, and the file and mode of its --kubeconfig. */
function kubectlStandIn(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-eks-kubectl-"));
  const bin = path.join(dir, "kubectl");
  writeFileSync(bin, `#!/bin/sh\necho "$*"\n`, { mode: 0o755 });
  return bin;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const spec = (over: Partial<HelmTargetSpec> = {}): HelmTargetSpec => ({ kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-example", credential: null, health: null, eks: EKS, ...over });

describe("kubeAs on an EKS target (AFK-2146)", () => {
  it("assumes the role with the secret's key, reads the cluster, and hands kubectl and the script a 0600 kubeconfig named the context, removed after", async () => {
    const calls = standInAws();
    vi.stubEnv("AFK_KUBECTL", kubectlStandIn());
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", "");
    const credential = secretFile({ aws_access_key_id: "AKIAEXAMPLEKEY000001", aws_secret_access_key: "xxxxxxxxxxxxxxxxxxxx" });
    let seen: { config: string; mode: number; kc: Record<string, never>; args: string; creds: string } | null = null;
    await kubeAs({ ...spec({ credential }), target: "hub" }, async (k, env) => {
      const config = env.KUBECONFIG;
      const kc = JSON.parse(readFileSync(config, "utf8"));
      seen = { config, mode: statSync(config).mode & 0o777, kc, args: (await k(["get", "ns"])).stdout.trim(), creds: kc.users[0].user.exec.env[0].value };
    });
    expect(seen).not.toBeNull();
    const s = seen!;
    expect(s.mode).toBe(0o600);
    expect(statSync(path.dirname(s.config), { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(s.creds)).toBe(false);
    expect(s.args).toBe(`--kubeconfig ${s.config} --context afk-example get ns`);
    expect(s.kc).toMatchObject({ "current-context": "afk-example", contexts: [{ name: "afk-example" }], clusters: [{ cluster: { server: CLUSTER.cluster.endpoint } }] });
    expect((s.kc as unknown as { users: { user: { exec: { command: string; args: string[] } } }[] }).users[0].user.exec).toMatchObject({ command: process.execPath, args: [EKS_TOKEN_SCRIPT, "afk-example", "eu-west-2"] });
    expect(calls.map((c) => c.url)).toEqual(["https://sts.eu-west-2.amazonaws.com/", "https://eks.eu-west-2.amazonaws.com/clusters/afk-example"]);
    expect(new URLSearchParams(calls[0].body).get("RoleSessionName")).toBe("afk-deliver-hub");
    expect(new URLSearchParams(calls[0].body).get("RoleArn")).toBe(ROLE);
    expect(calls[0].headers.authorization).toContain("Credential=AKIAEXAMPLEKEY000001/");
    expect(calls[1].headers.authorization).toContain("Credential=ASIAEXAMPLESESSION01/");
  });

  it("removes the files when the run throws, and a long target's session name stays within STS's 64", async () => {
    const calls = standInAws();
    const credential = secretFile({ aws_access_key_id: "AKIAEXAMPLEKEY000001", aws_secret_access_key: "xxxxxxxxxxxxxxxxxxxx" });
    let dir = "";
    await expect(
      kubeAs({ ...spec({ credential }), target: "t".repeat(63) }, async (_k, env) => {
        dir = path.dirname(env.KUBECONFIG);
        throw new Error("the script failed");
      }),
    ).rejects.toThrow("the script failed");
    expect(existsSync(dir)).toBe(false);
    expect(new URLSearchParams(calls[0].body).get("RoleSessionName")).toHaveLength(64);
  });

  it("assumes the role on afk's web identity where the secret holds no key, or there is no credential, unsigned", async () => {
    const calls = standInAws();
    const tokenDir = mkdtempSync(path.join(tmpdir(), "afk-eks-wi-"));
    writeFileSync(path.join(tokenDir, "token"), "eyJ.projected.token");
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", path.join(tokenDir, "token"));
    for (const credential of [null, secretFile({ note: "none" })]) {
      await kubeAs({ ...spec({ credential }), target: "hub" }, async (_k, env) => expect(existsSync(env.KUBECONFIG)).toBe(true));
    }
    const sts = calls.filter((c) => c.url.startsWith("https://sts."));
    expect(sts).toHaveLength(2);
    for (const c of sts) {
      expect(Object.fromEntries(new URLSearchParams(c.body))).toMatchObject({ Action: "AssumeRoleWithWebIdentity", RoleArn: ROLE, RoleSessionName: "afk-deliver-hub", WebIdentityToken: "eyJ.projected.token" });
      expect(c.headers).not.toHaveProperty("authorization");
    }
  });

  it("reads a key pasted on the Delivery secrets card as create-access-key's JSON or the console's CSV, kept as one value", async () => {
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", "");
    const printed = JSON.stringify({ AccessKey: { UserName: "x-deliverer", AccessKeyId: "AKIABOGUSKEY00000001", Status: "Active", SecretAccessKey: "xxxxxxxxxxxxxxxxxxxx", CreateDate: "2026-10-28T00:00:00Z" } }, null, 4);
    const csv = "Access key ID,Secret access key\nAKIABOGUSKEY00000002,xxxxxxxxxxxxxxxxxxxx\n";
    for (const [value, id] of [[printed, "AKIABOGUSKEY00000001"], [csv, "AKIABOGUSKEY00000002"]]) {
      const calls = standInAws();
      await kubeAs({ ...spec({ credential: secretFile({ value }) }), target: "hub" }, async () => {});
      expect(calls[0].headers.authorization).toContain(`Credential=${id}/`);
    }
  });

  it("refuses a secret with half a key, and one with none where afk has no web identity, before calling AWS", async () => {
    const calls = standInAws();
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", "");
    const half = secretFile({ aws_access_key_id: "AKIAEXAMPLEKEY000001" });
    await expect(kubeAs({ ...spec({ credential: half }), target: "hub" }, async () => {})).rejects.toThrow(/one of aws_access_key_id and aws_secret_access_key without the other/);
    const none = secretFile({ kubeconfig: "apiVersion: v1" });
    await expect(kubeAs({ ...spec({ credential: none }), target: "hub" }, async () => {})).rejects.toThrow(/holds no access key .*, and this afk has no AWS_WEB_IDENTITY_TOKEN_FILE/);
    await expect(kubeAs({ ...spec(), target: "hub" }, async () => {})).rejects.toThrow(/hub names no credential/);
    expect(calls).toEqual([]);
  });

  it("a written kubeconfig's user runs as kubectl would, and prints an ExecCredential", async () => {
    standInAws();
    const credential = secretFile({ aws_access_key_id: "AKIAEXAMPLEKEY000001", aws_secret_access_key: "xxxxxxxxxxxxxxxxxxxx" });
    const out = await kubeAs({ ...spec({ credential }), target: "hub" }, async (_k, env) => {
      const exec = JSON.parse(readFileSync(env.KUBECONFIG, "utf8")).users[0].user.exec;
      return JSON.parse(execFileSync(exec.command, exec.args, { env: { PATH: process.env.PATH, NODE_ENV: "test" as const, [exec.env[0].name]: exec.env[0].value }, encoding: "utf8" }));
    });
    expect(out).toMatchObject({ kind: "ExecCredential", status: { token: expect.stringMatching(/^k8s-aws-v1\./) } });
  });
});

describe("a helm target's eks declaration (AFK-2146)", () => {
  const product = { name: "afk", repos: [{ name: "afk-deploy" }] } as never;

  it("is validated, and refused with a Job", () => {
    const ok = helmTargetSchema.parse({ ...spec({ credential: "openbao:delivery/x/clients/c/aws" }) });
    expect(ok.eks).toEqual(EKS);
    expect(targetProblem(product, "hub", ok)).toBeNull();
    expect(helmTargetSchema.safeParse({ ...ok, eks: { ...EKS, roleArn: "arn:aws:iam::111111111111:user/x" } }).success).toBe(false);
    expect(helmTargetSchema.safeParse({ ...ok, eks: { ...EKS, region: "cn-north-1" } }).success).toBe(false);
    expect(helmTargetSchema.safeParse({ ...ok, eks: { ...EKS, cluster: "afk example" } }).success).toBe(false);
    expect(helmTargetSchema.safeParse({ ...ok, eks: null }).success).toBe(true);
    expect(targetProblem(product, "hub", { ...ok, eks: { ...EKS, region: "eu-west" } })).toMatch(/eks.region: eu-west isn't an AWS region/);
    const job = { namespace: "afk-deliver-hub", serviceAccount: "afk-deliver-hub", like: "afk/afk-hub/afk" };
    expect(targetProblem(product, "hub", { ...ok, job })).toMatch(/a helm target on EKS applies in afk's own process: a Job runs inside the target's cluster/);
  });

  it("says where it reaches and as whom", () => {
    const withKey = spec({ credential: "openbao:delivery/x/clients/c/aws" });
    const lines = describeTarget("hub", withKey).join("\n");
    expect(lines).toContain(`reaches EKS cluster afk-example in eu-west-2 as ${ROLE}, signing with the delivery secret's key: openbao:delivery/x/clients/c/aws`);
    expect(lines).not.toContain("kubeconfig: openbao");
    expect(describeTarget("hub", spec()).join("\n")).toContain("on afk's own web identity");
    expect(targetWhere(withKey)).toBe("afk-deploy/deploy/hub/install.sh hub into EKS afk-example in eu-west-2");
  });
});
