import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  accountEnv,
  accountLaunch,
  CredentialUnreadable,
  expectedApiKeySource,
  expectedUsageProvider,
  mapModel,
  providerModelId,
  readAccountSecret,
  readPastedSecret,
  readPastedToken,
  replaceToken,
  withoutProviderEnv,
  writeNewToken,
} from "./account-token";
import { FIRST_PARTY_PINS } from "./guardrails/cli-launch";
import type { Account } from "./domain/clients";

const scratch = () => mkdtempSync(path.join(tmpdir(), "afk-accounts-"));

const account = (tokenPath: string): Account => ({
  id: "a",
  name: "Acme",
  provider: "subscription",
  tokenPath,
  providerSettings: {},
  modelMap: {},
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: null, weekly: null, monthly: null },
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-09-25T00:00:00.000Z",
});

describe("account tokens", () => {
  it("writes a new token readable by the user alone, and never over an existing file", () => {
    const dir = scratch();
    const first = writeNewToken("Acme Limited", "tok-1", dir);
    const second = writeNewToken("Acme Limited", "tok-2", dir);
    expect(path.basename(first)).toBe("acme-limited.token");
    expect(path.basename(second)).toBe("acme-limited-2.token");
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(readFileSync(first, "utf8").trim()).toBe("tok-1");
  });

  it("replaces a token in place, still at mode 600", () => {
    const dir = scratch();
    const file = writeNewToken("Acme", "old", dir);
    replaceToken(file, "new");
    expect(readFileSync(file, "utf8").trim()).toBe("new");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("hands a spawn the trimmed token", async () => {
    const file = path.join(scratch(), "t.token");
    writeFileSync(file, "  sk-ant-oat01-abc\n");
    expect(await accountEnv(account(file))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-abc", ...FIRST_PARTY_PINS });
  });

  it("fails naming the account when the token is missing or empty", async () => {
    const dir = scratch();
    await expect(accountEnv(account(path.join(dir, "gone.token")))).rejects.toThrow(
      /Acme's Claude token could not be read .*ENOENT/,
    );
    const empty = path.join(dir, "empty.token");
    writeFileSync(empty, "\n");
    await expect(accountEnv(account(empty))).rejects.toThrow(/Acme's Claude token file .* is empty/);
  });

  /* AFK-1983: the account's own fault is a CredentialUnreadable naming it, so
     a start that meets it stamps the account. OpenBao not loaded is the
     board's, and is never one. */
  it("throws CredentialUnreadable for the account's own fault, and not for OpenBao's", () => {
    const dir = scratch();
    const gone = account(path.join(dir, "gone.token"));
    expect(() => readAccountSecret(gone)).toThrow(CredentialUnreadable);
    try {
      readAccountSecret(gone);
    } catch (e) {
      expect((e as CredentialUnreadable).accountId).toBe(gone.id);
    }
    const inBao = account("openbao:afk/claude/acme");
    let thrown: unknown = null;
    try {
      readAccountSecret(inBao);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(CredentialUnreadable);
  });

  it("takes a pasted token trimmed, and refuses one that is empty or broken up", () => {
    expect(readPastedToken("  sk-ant-oat01-x \n")).toEqual({ token: "sk-ant-oat01-x" });
    expect(readPastedToken("")).toHaveProperty("error");
    expect(readPastedToken("sk-ant oat01")).toHaveProperty("error");
    expect(readPastedToken(undefined)).toHaveProperty("error");
  });
});

/* AFK-839: each provider's variables, credential helper and model names. */
describe("an account's launch, by provider", () => {
  const on = (provider: Account["provider"], secret: Record<string, string>, extra: Partial<Account> = {}): Account => {
    const file = path.join(scratch(), "secret");
    writeFileSync(file, provider === "subscription" ? secret.token : JSON.stringify(secret));
    return { ...account(file), name: "Northwind", provider, ...extra };
  };

  it("gives a scripted account nothing: no credential read, no variable, no file (AFK-1369)", async () => {
    const dir = scratch();
    const scripted: Account = { ...account("none:scripted"), name: "Fixture scripted", provider: "scripted" };
    expect(readAccountSecret(scripted)).toEqual({});
    expect(await accountLaunch(scripted, dir)).toEqual({ env: {}, settings: {} });
    expect(readdirSync(dir)).toEqual([]);
    expect(readPastedSecret("scripted", { apiKey: "sk-ant-api03-k" })).toEqual({ error: "A scripted account holds no credential." });
  });

  it("gives a Kiro session only a placeholder where Kiro is the stand-in, and no launch anywhere else (AFK-6741)", async () => {
    const kiro = on("kiro", { apiKey: "ksk_standin_fixture_key" }, { providerSettings: { region: "eu-central-1" } });
    // In the suite, as on a tier, a session runs the scripted ACP agent, which reads no key.
    expect(await accountLaunch(kiro, scratch(), { session: true })).toEqual({ env: { KIRO_API_KEY: "afk-kiro-standin-placeholder" }, settings: {} });
    await expect(accountLaunch(kiro, scratch())).rejects.toThrow("Northwind is a Kiro account, which runs kiro-cli, not Claude Code.");
    const was = { tier: process.env.AFK_TIER, vitest: process.env.VITEST };
    delete process.env.AFK_TIER;
    delete process.env.VITEST;
    try {
      // Its key stays in the cell's gateway: a session off one has no launch at all.
      await expect(accountLaunch(kiro, scratch(), { session: true })).rejects.toThrow("Northwind is a Kiro account, whose sessions run only in a cell whose gateway holds its key.");
    } finally {
      if (was.tier !== undefined) process.env.AFK_TIER = was.tier;
      if (was.vitest !== undefined) process.env.VITEST = was.vitest;
    }
    expect(expectedUsageProvider("kiro")).toBe("kiro");
    expect(expectedApiKeySource("kiro")).toBeNull();
  });

  it("hands a subscription its token, its aliases pinned to the models before 5.6 (AFK-15171), and nothing paid", async () => {
    expect(await accountLaunch(on("subscription", { token: "sk-ant-oat01-x" }), scratch())).toEqual({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5", ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1" },
      settings: {},
    });
  });

  it("signs an API key in through apiKeyHelper, from a mode-600 file, with no key in the environment", async () => {
    const dir = scratch();
    const launch = await accountLaunch(on("anthropic", { apiKey: "sk-ant-api03-k" }), dir);
    expect(launch.env).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5", ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1" });
    expect(JSON.stringify(launch.env)).not.toContain("sk-ant-api03-k");
    const file = path.join(dir, "claude-api-key");
    expect(launch.settings).toEqual({ apiKeyHelper: `cat '${file}'` });
    expect(readFileSync(file, "utf8").trim()).toBe("sk-ant-api03-k");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("writes the helper of two launches at once into one dir whole, beside it under names of their own (AFK-14253)", async () => {
    const dir = scratch();
    const a = on("anthropic", { apiKey: "sk-ant-api03-k" });
    await Promise.all([accountLaunch(a, dir), accountLaunch(a, dir), accountLaunch(a, dir)]);
    expect(readdirSync(dir)).toEqual(["claude-api-key"]);
    expect(readFileSync(path.join(dir, "claude-api-key"), "utf8")).toBe("sk-ant-api03-k\n");
  });

  it("gives Bedrock on a bearer key its region, key and every alias pinned from the map", async () => {
    const launch = await accountLaunch(
      on("bedrock", { bearerToken: "ABSK-x" }, {
        providerSettings: { region: "eu-north-1" },
        modelMap: {
          "claude-opus-5-5": "eu.anthropic.claude-opus-5-5",
          "claude-sonnet-5": "eu.anthropic.claude-sonnet-5",
          "claude-sonnet-5-5": "eu.anthropic.claude-sonnet-5-5",
          "claude-haiku-5-5": "eu.anthropic.claude-haiku-5-5",
        },
      }),
      scratch(),
    );
    expect(launch).toEqual({
      env: {
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_REGION: "eu-north-1",
        AWS_BEARER_TOKEN_BEDROCK: "ABSK-x",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "eu.anthropic.claude-opus-5-5",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "eu.anthropic.claude-sonnet-5-5",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "eu.anthropic.claude-haiku-5-5",
        CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
      },
      settings: {},
    });
  });

  it("gives Bedrock on IAM keys an export command and no AWS key in the environment", async () => {
    const dir = scratch();
    const launch = await accountLaunch(
      on("bedrock", { accessKeyId: "AKIAX", secretAccessKey: "sec" }, { providerSettings: { region: "eu-west-2" } }),
      dir,
    );
    expect(Object.keys(launch.env).sort()).toEqual(["AWS_REGION", "CLAUDE_CODE_PROMPT_CACHE_TTL", "CLAUDE_CODE_USE_BEDROCK"]);
    expect(launch.settings.awsCredentialExport).toContain("aws-session.mjs");
    expect(launch.settings.awsCredentialExport).toContain(path.join(dir, "claude-aws-keys.json"));
    expect(launch.settings.awsCredentialExport).toMatch(/'eu-west-2'$/);
    expect(JSON.parse(readFileSync(path.join(dir, "claude-aws-keys.json"), "utf8"))).toEqual({
      Credentials: { AccessKeyId: "AKIAX", SecretAccessKey: "sec" },
    });
  });

  it("refuses a Bedrock account with no region, naming it", async () => {
    await expect(accountLaunch(on("bedrock", { bearerToken: "k" }), scratch())).rejects.toThrow(/Northwind has no AWS Region/);
  });

  it("maps a model through the map, an alias through its pin, and refuses the rest naming the account", () => {
    const bedrock = { ...account("/x"), name: "Northwind Bedrock", provider: "bedrock" as const, modelMap: { "claude-haiku-5-5": "eu.h" } };
    expect(mapModel(bedrock, "claude-haiku-5-5")).toBe("eu.h");
    expect(mapModel(bedrock, "haiku")).toBe("haiku");
    expect(providerModelId(bedrock, "haiku")).toBe("eu.h");
    expect(mapModel(bedrock, undefined)).toBeUndefined();
    expect(() => mapModel(bedrock, "claude-fable-5-1")).toThrow(/Northwind Bedrock \(Amazon Bedrock\) doesn't map claude-fable-5-1/);
    expect(() => mapModel(bedrock, "sonnet")).toThrow(/doesn't map sonnet/);
    // A subscription and an API key take first-party IDs as they are.
    expect(mapModel({ ...bedrock, provider: "anthropic" }, "claude-fable-5-1")).toBe("claude-fable-5-1");
  });

  it("serves a model with a context-window tag from its bare entry, keeping the tag (AFK-2987)", () => {
    const bedrock = {
      ...account("/x"),
      provider: "bedrock" as const,
      providerSettings: { region: "eu-west-2" },
      modelMap: { "claude-fable-5-1": "eu.anthropic.claude-fable-5-1-v1:0" },
    };
    expect(providerModelId(bedrock, "claude-fable-5-1[1m]")).toBe("eu.anthropic.claude-fable-5-1-v1:0[1m]");
    expect(mapModel(bedrock, "claude-fable-5-1[1m]")).toBe("eu.anthropic.claude-fable-5-1-v1:0[1m]");
    expect(mapModel(bedrock, "claude-fable-5-1")).toBe("eu.anthropic.claude-fable-5-1-v1:0");
    // The ID passed back, tag and all, is already the provider's.
    expect(mapModel(bedrock, "eu.anthropic.claude-fable-5-1-v1:0[1m]")).toBe("eu.anthropic.claude-fable-5-1-v1:0[1m]");
    // A tagged entry is the model's own, and an entry already tagged keeps its tag.
    const tagged = { ...bedrock, modelMap: { "claude-fable-5-1[1m]": "eu.f[1m]", "claude-opus-5-5": "eu.o[1m]" } };
    expect(mapModel(tagged, "claude-fable-5-1[1m]")).toBe("eu.f[1m]");
    expect(mapModel(tagged, "claude-opus-5-5[1m]")).toBe("eu.o[1m]");
    expect(() => mapModel(tagged, "claude-fable-5-1")).toThrow(/doesn't map claude-fable-5-1/);
    // The residency judges the ID's prefix, tag or not.
    const global = { ...bedrock, modelMap: { "claude-fable-5-1": "global.anthropic.claude-fable-5-1-v1:0" } };
    expect(() => mapModel(global, "claude-fable-5-1[1m]")).toThrow(/outside its residency/);
  });

  it("drops every provider variable the login shell carries, and nothing else", () => {
    expect(
      withoutProviderEnv({
        PATH: "/bin",
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "product's own",
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_API_KEY: "k",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "x",
        AWS_BEARER_TOKEN_BEDROCK: "b",
        CLAUDE_CODE_OAUTH_TOKEN: "t",
      }),
    ).toEqual({ PATH: "/bin", AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "product's own" });
  });

  it("reads each provider's pasted fields, and Bedrock's either form", () => {
    expect(readPastedSecret("anthropic", { apiKey: " sk-ant-api03-k " })).toEqual({ secret: { apiKey: "sk-ant-api03-k" } });
    expect(readPastedSecret("anthropic", {})).toHaveProperty("error");
    expect(readPastedSecret("bedrock", { bearerToken: "ABSK" })).toEqual({ secret: { bearerToken: "ABSK" } });
    expect(readPastedSecret("bedrock", { accessKeyId: "AKIA", secretAccessKey: "s" })).toEqual({
      secret: { accessKeyId: "AKIA", secretAccessKey: "s" },
    });
    expect(readPastedSecret("bedrock", { accessKeyId: "AKIA" })).toHaveProperty("error");
    expect(readPastedSecret("subscription", { token: "sk-ant-oat01-x" })).toEqual({ secret: { token: "sk-ant-oat01-x" } });
  });

  it("asks an API key's init for apiKeyHelper, and no other provider's", () => {
    expect(expectedApiKeySource("anthropic")).toBe("apiKeyHelper");
    expect(expectedApiKeySource("subscription")).toBeNull();
    expect(expectedApiKeySource("bedrock")).toBeNull();
  });
});
