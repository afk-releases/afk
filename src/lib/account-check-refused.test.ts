import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";

/* AFK-1983: Check says in its report whether the provider refused the
   credential, rather than leaving the route to match its words. A Bedrock API
   key refused in its Region counts, as a session's cloud_credential_error
   there stamps it; a turn that failed some other way doesn't. */
const script = vi.hoisted(() => ({ messages: [] as unknown[], region: null as string | null, refusedByBedrock: false }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    supportedModels: async () => [],
    close: () => {},
    async *[Symbol.asyncIterator]() {
      for (const m of script.messages) yield m;
    },
  }),
}));
vi.mock("./bedrock-access", () => ({
  modelServed: async () => ({ served: !script.refusedByBedrock, reason: null, refusedCredential: script.refusedByBedrock }),
  apiKeyHomeRegion: async () => script.region,
}));
vi.mock("./shell-env", () => ({ minimalLaunch: () => ({ env: {}, settings: {} }) }));

const { checkAccount } = await import("./account-check");

function account(provider: Account["provider"], secret: string, extra: Partial<Account> = {}): Account {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-check-"));
  const tokenPath = path.join(dir, "secret");
  writeFileSync(tokenPath, secret);
  return {
    id: `check-${path.basename(dir)}`,
    name: "Northwind",
    provider,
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
    createdAt: "2026-10-24T00:00:00.000Z",
    ...extra,
  };
}

beforeEach(() => {
  script.messages = [];
  script.region = null;
  script.refusedByBedrock = false;
});

describe("Check's refusal", () => {
  it("is a refusal when the provider refuses the credential", async () => {
    script.messages = [{ type: "system", subtype: "init" }, { type: "assistant", error: "authentication_failed" }];
    const report = await checkAccount(account("subscription", "sk-ant-oat01-test"));
    expect(report).toMatchObject({ signedIn: false, refused: true, error: "Claude refused this token." });
  });

  it("is a refusal when Bedrock refuses an API key in its Region", async () => {
    script.refusedByBedrock = true;
    script.region = "us-east-1";
    const a = account("bedrock", JSON.stringify({ bearerToken: "ABSK-test" }), {
      providerSettings: { region: "eu-west-2" },
      modelMap: { haiku: "eu.anthropic.claude-haiku-5-5" },
    });
    const report = await checkAccount(a);
    expect(report.refused).toBe(true);
    expect(report.error).toMatch(/^Bedrock refused this API key in eu-west-2, and takes it in us-east-1\./);
  });

  it("is no refusal when the turn fails some other way, or signs in", async () => {
    script.messages = [{ type: "result", is_error: true, result: "overloaded" }];
    expect(await checkAccount(account("subscription", "sk-ant-oat01-test"))).toMatchObject({ signedIn: false, refused: false });
    script.messages = [{ type: "result", is_error: false }];
    expect(await checkAccount(account("subscription", "sk-ant-oat01-test"))).toMatchObject({ signedIn: true, refused: false });
  });

  it("is no refusal when the credential can't be read at all", async () => {
    const a = account("subscription", "");
    const report = await checkAccount(a);
    expect(report).toMatchObject({ signedIn: false, refused: false });
    expect(report.error).toMatch(/is empty/);
  });
});
