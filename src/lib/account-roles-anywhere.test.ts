import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openBaoIssueRefusal } from "./gateway/openbao-pki.fixture";
import type { Account } from "./domain/clients";

/* AFK-2634: a Bedrock account on IAM Roles Anywhere. Its secret is only the
   mark; its trust anchor, profile and role are its settings. It serves only
   sessions in a cell, whose gateway holds the certificate; afk's server holds
   one of its own, `cell:hub account:<id>`, for Check. */
const script = vi.hoisted(() => ({
  messages: [] as unknown[],
  signedWith: [] as Record<string, string>[],
  // Each Check turn's helper directory, and whether its trust file was there while the turn ran.
  turns: [] as { dir: string | null; trustWritten: boolean }[],
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    const { existsSync } = require("node:fs") as typeof import("node:fs");
    const turn = script.turns.at(-1);
    if (turn?.dir) turn.trustWritten = existsSync(`${turn.dir}/claude-aws-roles-anywhere.json`);
    return {
    supportedModels: async () => [],
    close: () => {},
    async *[Symbol.asyncIterator]() {
      for (const m of script.messages) yield m;
    },
    };
  },
}));
vi.mock("./bedrock-access", () => ({
  modelServed: async (secret: Record<string, string>) => {
    script.signedWith.push(secret);
    return { served: true, reason: null, refusedCredential: false };
  },
  apiKeyHomeRegion: async () => null,
  profileDestinations: async () => null,
}));
// Check's launch as it runs, minus the shell: the account's own launch, in the turn's directory where Check gives one.
vi.mock("./shell-env", async () => {
  const { accountLaunch } = await import("./account-token");
  return {
    minimalLaunch: async (account: Account, check?: { dir: string }) => {
      script.turns.push({ dir: check?.dir ?? null, trustWritten: false });
      return check ? await accountLaunch(account, check.dir, { hubSigned: true }) : await accountLaunch(account, "/nowhere-for-other-calls");
    },
  };
});

const { checkAccount, checkDraft } = await import("./account-check");
const { accountLaunch, readPastedSecret } = await import("./account-token");
const { keylessTrustError, readProviderSettings } = await import("./account-fields");
const { holdRolesAnywhereCertificate, forgetRolesAnywhereCertificates } = await import("./roles-anywhere-held");
const { setGatewayWriterFetchForTests } = await import("./gateway/writer");

const dir = mkdtempSync(path.join(tmpdir(), "afk-account-ra-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-subj", "/CN=afk installation CA", "-days", "800", "-out", "ca.crt");
function issue(cn: string): { certificate: string; private_key: string } {
  openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "leaf.key");
  openssl("req", "-new", "-key", "leaf.key", "-subj", `/CN=${cn}`, "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "800", "-out", "leaf.crt");
  return { certificate: readFileSync(path.join(dir, "leaf.crt"), "utf8"), private_key: readFileSync(path.join(dir, "leaf.key"), "utf8") };
}

const TRUST = {
  region: "eu-west-2",
  trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
  profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
  roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
};

function account(id: string, providerSettings: Account["providerSettings"] = TRUST): Account {
  const tokenPath = path.join(mkdtempSync(path.join(dir, "acct-")), "secret");
  writeFileSync(tokenPath, JSON.stringify({ rolesAnywhere: "true" }));
  return {
    id,
    name: "Northwind",
    provider: "bedrock",
    tokenPath,
    providerSettings,
    modelMap: { "claude-haiku-4-5": "eu.anthropic.claude-haiku-4-5-20251001-v1:0" },
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: "2026-10-30T00:00:00.000Z",
  };
}

describe("an IAM Roles Anywhere credential, as Add account sends it", () => {
  it("is the mark alone, and needs its trust anchor, profile and role", () => {
    expect(readPastedSecret("bedrock", { rolesAnywhere: true })).toEqual({ secret: { rolesAnywhere: "true" } });
    const settings = readProviderSettings("bedrock", TRUST);
    expect(settings).toEqual({ settings: TRUST });
    expect(keylessTrustError("bedrock", { rolesAnywhere: "true" }, { region: "eu-west-2" })).toMatch(/trust anchor's ARN/);
    expect(keylessTrustError("bedrock", { rolesAnywhere: "true" }, { region: "eu-west-2", trustAnchorArn: TRUST.trustAnchorArn })).toMatch(/profile's ARN/);
    expect(keylessTrustError("bedrock", { rolesAnywhere: "true" }, TRUST)).toBeNull();
    expect(readProviderSettings("bedrock", { ...TRUST, trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/x" })).toEqual({
      error: expect.stringMatching(/trust anchor's ARN/),
    });
  });
});

describe("a spawn on a Roles Anywhere account", () => {
  afterEach(() => forgetRolesAnywhereCertificates());

  it("refuses any session of its own: only a cell's gateway signs for one", async () => {
    await expect(accountLaunch(account("acct-1"), path.join(dir, "s1"), { session: true })).rejects.toThrow(/serves only sessions in a cell/);
  });

  it("signs nothing for any call but Check's turn, a classifier's included, even with the server's certificate held", async () => {
    const a = account("acct-2b");
    const leaf = issue("cell:hub account:acct-2b");
    holdRolesAnywhereCertificate(a.id, { certificate: leaf.certificate, privateKey: leaf.private_key, notAfter: new Date(Date.now() + 20 * 3600_000).toISOString() });
    const helpers = path.join(dir, "h2");
    await expect(accountLaunch(a, helpers)).rejects.toThrow(/serves only sessions in a cell/);
    await expect(accountLaunch(a, helpers, { session: true })).rejects.toThrow(/serves only sessions in a cell/);
    expect(existsSync(path.join(helpers, "claude-aws-roles-anywhere.json"))).toBe(false);
  });

  it("gives Check's CLI turn the server's own certificate in a mode-600 file, traded by aws-session.mjs", async () => {
    const a = account("acct-2");
    await expect(accountLaunch(a, path.join(dir, "h0"), { hubSigned: true })).rejects.toThrow(/holds no certificate for it yet/);
    const leaf = issue("cell:hub account:acct-2");
    holdRolesAnywhereCertificate(a.id, { certificate: leaf.certificate, privateKey: leaf.private_key, notAfter: new Date(Date.now() + 20 * 3600_000).toISOString() });
    const helpers = path.join(dir, "h1");
    const launch = await accountLaunch(a, helpers, { hubSigned: true });
    expect(launch.env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-2" });
    expect(launch.settings.awsCredentialExport).toMatch(/aws-session\.mjs' '--roles-anywhere' '.*claude-aws-roles-anywhere\.json' 'eu-west-2'$/);
    const file = path.join(helpers, "claude-aws-roles-anywhere.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ ...TRUST, certificate: leaf.certificate });
    // No AWS key, and nothing in the environment.
    expect(JSON.stringify(launch)).not.toMatch(/BEGIN|AKIA|ASIA|AWS_ACCESS_KEY_ID|AWS_BEARER/);
  });
});

describe("Check on a Roles Anywhere account", () => {
  const before = process.env.AFK_CELLS_OPENBAO_ADDR;
  const issued: string[] = [];
  const sessions: { subject: string }[] = [];
  let refusal: string | null = null;

  beforeEach(() => {
    script.messages = [{ type: "result", subtype: "success", is_error: false, result: "OK", modelUsage: {} }];
    script.signedWith = [];
    script.turns = [];
    issued.length = 0;
    sessions.length = 0;
    refusal = null;
    forgetRolesAnywhereCertificates();
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(init.body as string) : {};
      if (url.endsWith("/auth/jwt-cells/login")) {
        const claims = JSON.parse(Buffer.from(String(body.jwt).split(".")[1], "base64url").toString());
        expect(claims).toMatchObject({ purpose: "gateway-pki", cell: "hub" });
        return new Response(JSON.stringify({ auth: { client_token: "hvs.pki" } }), { status: 200 });
      }
      if (url.endsWith("/v1/pki-gateway/issue/gateway")) {
        issued.push(body.common_name);
        const refused = openBaoIssueRefusal(body);
        if (refused) return new Response(JSON.stringify({ errors: [refused] }), { status: 400 });
        return new Response(JSON.stringify({ data: issue(body.common_name) }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as never);
    // A stand-in Roles Anywhere: it reads the subject the trade presents, and refuses as told.
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("https://rolesanywhere.eu-west-2.amazonaws.com/sessions");
      const { X509Certificate } = await import("node:crypto");
      const cert = new X509Certificate(Buffer.from((init.headers as Record<string, string>)["x-amz-x509"], "base64"));
      sessions.push({ subject: cert.subject });
      if (refusal) return new Response(JSON.stringify({ message: refusal }), { status: 403 });
      return new Response(
        JSON.stringify({ credentialSet: [{ credentials: { accessKeyId: "ASIAHUB", secretAccessKey: "s", sessionToken: "hub-session", expiration: "2026-10-30T08:00:00Z" } }] }),
        { status: 201 },
      );
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setGatewayWriterFetchForTests(null);
    if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
    else process.env.AFK_CELLS_OPENBAO_ADDR = before;
  });

  it("trades the hub's own certificate, signs Bedrock's calls with the session, and lists the subjects its role must trust", async () => {
    const a = account("acct-3");
    const report = await checkAccount(a, { record: false });
    expect(issued).toEqual(["cell:hub account:acct-3"]);
    expect(sessions).toEqual([{ subject: "CN=cell:hub account:acct-3" }]);
    expect(script.signedWith.length).toBeGreaterThan(0);
    for (const s of script.signedWith) expect(s).toMatchObject({ accessKeyId: "ASIAHUB", sessionToken: "hub-session" });
    expect(report.subjects).toEqual(["cell:hub account:acct-3"]);
    // Its CLI turn read the certificate from a directory of the turn's own, which is gone once the turn ends.
    expect(script.turns).toHaveLength(1);
    expect(script.turns[0].dir).toMatch(/account-checks\/turn-[0-9a-f]{12}$/);
    expect(script.turns[0].trustWritten).toBe(true);
    expect(existsSync(script.turns[0].dir!)).toBe(false);
    // A second Check reuses the certificate it holds, with most of its day left.
    await checkAccount(a, { record: false });
    expect(issued).toHaveLength(1);
  });

  it("names which of the trust anchor, the profile or the role refused, as a refused credential", async () => {
    for (const [message, says] of [
      ["Untrusted signing certificate", /^The trust anchor refused afk's certificate\. Check that it names this installation's CA certificate and is enabled\. \(Untrusted signing certificate\)$/],
      ["Profile is disabled", /^The profile refused\. .*\(Profile is disabled\)$/],
      ["Unable to assume role for arn:aws:iam::123456789012:role/afk-bedrock", /^The role refused\. Check that the role's trust policy allows rolesanywhere\.amazonaws\.com .*\(Unable to assume role/],
    ] as const) {
      refusal = message;
      const report = await checkAccount(account(`acct-${message.length}`), { record: false });
      expect(report.signedIn).toBe(false);
      expect(report.refused).toBe(true);
      expect(report.error).toMatch(says);
      expect(report.subjects?.[0]).toMatch(/^cell:hub account:/);
    }
  });

  it("asks a draft to be added first, since its subject names the account's id", async () => {
    const report = await checkDraft({ name: "Draft", provider: "bedrock", secret: { rolesAnywhere: "true" }, providerSettings: TRUST, modelMap: {} });
    expect(report.error).toMatch(/Add the account first/);
    expect(issued).toEqual([]);
  });
});
