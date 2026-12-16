import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountSubject, issuerDiscovery, issuerJwks, mintAccountToken } from "./account-issuer";
import { keylessTrustError, readProviderSettings } from "./account-fields";
import { accountLaunch, externalAccount, isKeyless, keylessAudience, readPastedSecret } from "./account-token";
import type { Account } from "./domain/clients";
import { claudeRoute } from "./gateway/orders";
import { assumeBedrockRole, googleAccessToken } from "./keyless-exchange";
import { vertexEndpoint, vertexModelServed } from "./vertex-access";

const scratch = () => mkdtempSync(path.join(tmpdir(), "afk-keyless-"));

const WP = "projects/123456789/locations/global/workloadIdentityPools/afk/providers/afk-board";
const ROLE = "arn:aws:iam::111122223333:role/afk-bedrock";

const saved = { home: process.env.AFK_HOME, issuer: process.env.AFK_ISSUER };
beforeAll(() => {
  process.env.AFK_HOME = scratch();
  process.env.AFK_ISSUER = "https://issuer.example.test/board/";
});
afterAll(() => {
  for (const [k, v] of [["AFK_HOME", saved.home], ["AFK_ISSUER", saved.issuer]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const keyless = (provider: Account["provider"], providerSettings: Account["providerSettings"]): Account => {
  const file = path.join(scratch(), "secret");
  writeFileSync(file, JSON.stringify({ keyless: "true" }));
  return {
    id: "acc-1",
    name: "Northwind",
    provider,
    tokenPath: file,
    providerSettings,
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: "2026-10-17T00:00:00.000Z",
  };
};

const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<string, unknown>;

describe("afk's issuer", () => {
  it("mints a ten-minute RS256 token for the account, which its own JWKS verifies", () => {
    const now = Date.UTC(2026, 9, 17, 12);
    const { token, expiresAt } = mintAccountToken("acc-1", "sts.amazonaws.com", now);
    const [h, p, sig] = token.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const jwk = issuerJwks().keys[0];
    expect(header).toEqual({ alg: "RS256", typ: "JWT", kid: jwk.kid });
    expect(verify("sha256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(sig, "base64url"))).toBe(true);
    const c = claims(token);
    expect(c).toMatchObject({ iss: "https://issuer.example.test/board", sub: "account:acc-1", aud: "sts.amazonaws.com" });
    expect((c.exp as number) - (c.iat as number)).toBe(600);
    expect(expiresAt).toBe(c.exp);
  });

  it("keeps its key in the instance's own home, at mode 600, and reuses it", () => {
    const file = path.join(process.env.AFK_HOME!, "issuer", "signing.pem");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(issuerJwks().keys[0].kid).toBe(issuerJwks().keys[0].kid);
    expect(JSON.stringify(issuerJwks())).not.toContain("PRIVATE");
  });

  it("publishes a discovery document naming its JWKS beside it", () => {
    expect(issuerDiscovery()).toMatchObject({
      issuer: "https://issuer.example.test/board",
      jwks_uri: "https://issuer.example.test/board/jwks",
      id_token_signing_alg_values_supported: ["RS256"],
    });
  });

  it("mints nothing where the instance names no issuer", () => {
    const was = process.env.AFK_ISSUER;
    delete process.env.AFK_ISSUER;
    try {
      expect(() => mintAccountToken("acc-1", "x")).toThrow(/AFK_ISSUER/);
    } finally {
      process.env.AFK_ISSUER = was;
    }
  });

  it("names the account as the subject, never a session", () => {
    expect(accountSubject("acc-1")).toBe("account:acc-1");
  });
});

describe("a keyless account's fields", () => {
  it("takes Agent Platform's provider, with or without its prefix, and a service account", () => {
    expect(readProviderSettings("vertex", { region: "global", project: "p", workloadProvider: `//iam.googleapis.com/${WP}`, serviceAccount: "afk-claude@p.iam.gserviceaccount.com" })).toEqual({
      settings: { region: "global", project: "p", workloadProvider: WP, serviceAccount: "afk-claude@p.iam.gserviceaccount.com" },
    });
    expect(readProviderSettings("vertex", { region: "global", project: "p", workloadProvider: "pools/afk" })).toHaveProperty("error");
  });

  it("takes Bedrock's role ARN and refuses anything else", () => {
    expect(readProviderSettings("bedrock", { region: "eu-west-2", roleArn: ROLE })).toEqual({ settings: { region: "eu-west-2", roleArn: ROLE } });
    expect(readProviderSettings("bedrock", { region: "eu-west-2", roleArn: "afk-bedrock" })).toHaveProperty("error");
  });

  it("reads keyless as a credential with no key, and refuses it without its trust", () => {
    expect(readPastedSecret("vertex", { keyless: true })).toEqual({ secret: { keyless: "true" } });
    expect(readPastedSecret("bedrock", { keyless: true })).toEqual({ secret: { keyless: "true" } });
    expect(keylessTrustError("bedrock", { keyless: "true" }, { region: "eu-west-2" })).toMatch(/IAM role/);
    expect(keylessTrustError("vertex", { keyless: "true" }, { region: "global" })).toMatch(/Workload Identity/);
    expect(keylessTrustError("bedrock", { keyless: "true" }, { roleArn: ROLE })).toBeNull();
    expect(keylessTrustError("bedrock", { bearerToken: "k" }, {})).toBeNull();
  });
});

describe("a keyless account's launch", () => {
  it("gives a session's Agent Platform CLI an external_account credential that asks afk for each token", async () => {
    const dir = scratch();
    const account = keyless("vertex", { region: "global", project: "p", workloadProvider: WP, serviceAccount: "afk-claude@p.iam.gserviceaccount.com" });
    expect(isKeyless(account)).toBe(true);
    const launch = await accountLaunch(account, dir, { session: true });
    const file = path.join(dir, "claude-gcp-key.json");
    expect(launch.env).toMatchObject({
      CLAUDE_CODE_USE_VERTEX: "1",
      CLOUD_ML_REGION: "global",
      ANTHROPIC_VERTEX_PROJECT_ID: "p",
      GOOGLE_APPLICATION_CREDENTIALS: file,
      GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: "1",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const cred = JSON.parse(readFileSync(file, "utf8"));
    expect(cred).toMatchObject({
      type: "external_account",
      audience: `//iam.googleapis.com/${WP}`,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: "https://sts.googleapis.com/v1/token",
      service_account_impersonation_url:
        "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/afk-claude@p.iam.gserviceaccount.com:generateAccessToken",
    });
    expect(cred.credential_source.executable.command).toMatch(/account-token\.mjs gcp$/);
    expect(readFileSync(file, "utf8")).not.toMatch(/eyJ/);
  });

  it("hands a call with no session a token minted now, in a file", async () => {
    const dir = scratch();
    const launch = await accountLaunch(keyless("vertex", { region: "global", project: "p", workloadProvider: WP }), dir);
    expect(launch.env.GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES).toBeUndefined();
    const cred = JSON.parse(readFileSync(path.join(dir, "claude-gcp-key.json"), "utf8"));
    expect(cred.service_account_impersonation_url).toBeUndefined();
    expect(cred.credential_source).toEqual({ file: path.join(dir, "claude-account-token"), format: { type: "text" } });
    expect(claims(readFileSync(path.join(dir, "claude-account-token"), "utf8").trim())).toMatchObject({
      sub: "account:acc-1",
      aud: `//iam.googleapis.com/${WP}`,
    });
  });

  it("has Bedrock assume its role on afk's token, with no AWS key anywhere", async () => {
    const dir = scratch();
    const launch = await accountLaunch(keyless("bedrock", { region: "eu-west-2", roleArn: ROLE }), dir, { session: true });
    expect(Object.keys(launch.env).sort()).toEqual(["AWS_REGION", "CLAUDE_CODE_PROMPT_CACHE_TTL", "CLAUDE_CODE_USE_BEDROCK"]);
    expect(launch.settings.awsCredentialExport).toContain("'--web-identity'");
    expect(launch.settings.awsCredentialExport).toMatch(/'eu-west-2'$/);
    expect(JSON.parse(readFileSync(path.join(dir, "claude-aws-role.json"), "utf8"))).toEqual({ RoleArn: ROLE, RoleSessionName: "afk-acc-1" });
    const noSession = scratch();
    await accountLaunch(keyless("bedrock", { region: "eu-west-2", roleArn: ROLE }), noSession);
    expect(JSON.parse(readFileSync(path.join(noSession, "claude-aws-role.json"), "utf8")).TokenFile).toBe(path.join(noSession, "claude-account-token"));
  });

  it("fails naming the account where its trust isn't set", async () => {
    await expect(accountLaunch(keyless("bedrock", { region: "eu-west-2" }), scratch(), { session: true })).rejects.toThrow(/Northwind .*IAM role/);
    expect(() => keylessAudience(keyless("vertex", { region: "global", project: "p" }))).toThrow(/Northwind .*Workload Identity/);
  });

  it("keeps a keyless account off the gateway, which can't mint its tokens", () => {
    expect(claudeRoute(keyless("bedrock", { region: "eu-west-2", roleArn: ROLE }))).toBeNull();
  });

  it("names the executable's command once, so a pod can move its paths", () => {
    const cred = externalAccount(keyless("vertex", { region: "global", project: "p", workloadProvider: WP }), null);
    expect((cred.credential_source as { executable: { command: string } }).executable.command.split(" ")).toHaveLength(3);
  });
});

describe("the CLI's token, fetched from afk", () => {
  let server: Server;
  let url = "";
  let seen: { path?: string; auth?: string; protocol?: string } = {};
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen = { path: req.url, auth: req.headers.authorization, protocol: req.headers["x-afk-runner-protocol"] as string };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ token: "eyJ.t.s", expiresAt: 1_800_000_000 }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("asks with the session's runner token, read from its git config file", async () => {
    const { accountToken } = await import("../../runner/account-token.mjs");
    const gitConfig = path.join(scratch(), "runner.gitconfig");
    writeFileSync(gitConfig, `[http "${url}/git/"]\n\textraHeader = Authorization: Bearer runner-tok\n`);
    expect(await accountToken({ AFK_URL: url, AFK_SESSION_ID: "s-1", AFK_GIT_CONFIG: gitConfig })).toEqual({ token: "eyJ.t.s", expiresAt: 1_800_000_000 });
    expect(seen).toEqual({ path: "/api/runner/s-1/account-token", auth: "Bearer runner-tok", protocol: "1" });
  });
});

describe("Check's direct calls on a keyless account", () => {
  const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("assumes Bedrock's role on afk's token and signs with the session", async () => {
    let sent = new URLSearchParams();
    const session = await assumeBedrockRole(keyless("bedrock", { region: "eu-west-2", roleArn: ROLE }), async (input, init) => {
      expect(String(input)).toBe("https://sts.eu-west-2.amazonaws.com/");
      sent = new URLSearchParams(String(init?.body));
      return answer(200, { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: { AccessKeyId: "ASIA", SecretAccessKey: "s", SessionToken: "st" } } } });
    });
    expect(session).toEqual({ accessKeyId: "ASIA", secretAccessKey: "s", sessionToken: "st" });
    expect(sent.get("Action")).toBe("AssumeRoleWithWebIdentity");
    expect(sent.get("RoleArn")).toBe(ROLE);
    expect(claims(sent.get("WebIdentityToken")!)).toMatchObject({ sub: "account:acc-1", aud: "sts.amazonaws.com" });
  });

  it("says why AWS refused afk's token", async () => {
    await expect(
      assumeBedrockRole(keyless("bedrock", { region: "eu-west-2", roleArn: ROLE }), async () =>
        answer(400, { Error: { Message: "No OpenIDConnect provider found in your account for https://issuer.example.test/board" } }),
      ),
    ).rejects.toThrow(/No OpenIDConnect provider/);
  });

  it("trades afk's token at Google's STS, then impersonates the service account", async () => {
    const calls: string[] = [];
    const token = await googleAccessToken(
      keyless("vertex", { region: "global", project: "p", workloadProvider: WP, serviceAccount: "afk-claude@p.iam.gserviceaccount.com" }),
      async (input, init) => {
        calls.push(String(input));
        if (String(input).startsWith("https://sts.googleapis.com")) {
          expect(JSON.parse(String(init?.body))).toMatchObject({ audience: `//iam.googleapis.com/${WP}`, subjectTokenType: "urn:ietf:params:oauth:token-type:jwt" });
          return answer(200, { access_token: "federated" });
        }
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer federated");
        return answer(200, { accessToken: "impersonated" });
      },
    );
    expect(token).toBe("impersonated");
    expect(calls).toHaveLength(2);
  });

  it("names a model the project has no quota for, rather than calling it throttled", async () => {
    expect(vertexEndpoint("p", "global", "claude-opus-5-5")).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/anthropic/models/claude-opus-5-5:rawPredict",
    );
    expect(vertexEndpoint("p", "europe-west1", "m")).toMatch(/^https:\/\/europe-west1-aiplatform\.googleapis\.com\//);
    const quota = await vertexModelServed("t", "p", "global", "claude-opus-5-5", async () =>
      answer(429, [{ error: { code: 429, message: "Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model", status: "RESOURCE_EXHAUSTED" } }]),
    );
    expect(quota).toMatchObject({ served: false, refusedCredential: false });
    expect(quota.reason).toMatch(/no quota/);
    expect(await vertexModelServed("t", "p", "global", "m", async () => answer(200, {}))).toEqual({ served: true, reason: null, refusedCredential: false });
    expect((await vertexModelServed("t", "p", "global", "m", async () => answer(403, { error: { message: "Permission denied" } }))).refusedCredential).toBe(true);
    const gated = await vertexModelServed("t", "p", "global", "claude-fable-5-1", async () =>
      answer(403, { error: { code: 403, message: "Access to this model requires data sharing to be enabled for publisher 'anthropic'. Please set `PublisherModelConfig.data_sharing_enabled_provider` to 'anthropic' via the setPublisherModelConfig API to use this model.", status: "PERMISSION_DENIED" } }),
    );
    expect(gated).toMatchObject({ served: false, refusedCredential: false });
    expect(gated.reason).toMatch(/share data with Anthropic/);
  });
});
