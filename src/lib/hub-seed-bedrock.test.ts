import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { accountSubject } from "./account-issuer";
import { isKeyless } from "./account-token";
import { ensureSeedBedrock, SEED_BEDROCK_NAME, seedBedrockFrom } from "./hub-seed-bedrock";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

// A hub's fixture seed's keyless Bedrock account (AFK-2146), at the id the AWS bootstrap's trust pins.
const ID = "0b7e3c1a-1111-4222-8333-444444444444";
const ROLE = "arn:aws:iam::111111111111:role/afk/afk-example-hub/afk-example-hub-bedrock";
const ENV = { AFK_SEED_BEDROCK_ACCOUNT_ID: ID, AFK_SEED_BEDROCK_ROLE_ARN: ROLE, AFK_SEED_BEDROCK_REGION: "eu-west-2" };

const dir = () => {
  const d = mkdtempSync(path.join(tmpdir(), "afk-seed-bedrock-"));
  onTestFinished(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

describe("the hub seed's keyless Bedrock account (AFK-2146)", () => {
  it("reads all three from its env or none, and refuses what isn't an id, a role or a Region", () => {
    expect(seedBedrockFrom({})).toBeNull();
    expect(seedBedrockFrom(ENV)).toEqual({ id: ID, roleArn: ROLE, region: "eu-west-2" });
    expect(seedBedrockFrom({ ...ENV, AFK_SEED_BEDROCK_REGION: "" })).toEqual({ error: expect.stringMatching(/all three/) });
    expect(seedBedrockFrom({ ...ENV, AFK_SEED_BEDROCK_ACCOUNT_ID: "a b" })).toEqual({ error: expect.stringMatching(/no account id/) });
    expect(seedBedrockFrom({ ...ENV, AFK_SEED_BEDROCK_ACCOUNT_ID: ID.toUpperCase() })).toEqual({ error: expect.stringMatching(/no account id/) });
    expect(seedBedrockFrom({ ...ENV, AFK_SEED_BEDROCK_ROLE_ARN: "afk-bedrock" })).toEqual({ error: expect.stringMatching(/no IAM role/) });
    expect(seedBedrockFrom({ ...ENV, AFK_SEED_BEDROCK_REGION: "London" })).toEqual({ error: expect.stringMatching(/no AWS Region/) });
  });

  it("makes it at that id, keyless with that role, so its tokens' subject is account:<id>", async () => {
    const store = openStore(TEST_DB);
    const accounts = dir();
    expect(await ensureSeedBedrock(store, { id: ID, roleArn: ROLE, region: "eu-west-2" }, accounts)).toMatch(/made at/);
    const account = (await store.getAccount(ID))!;
    expect(account).toMatchObject({ name: SEED_BEDROCK_NAME, provider: "bedrock", providerSettings: { roleArn: ROLE, region: "eu-west-2" } });
    expect(account.tokenPath).toBe(path.join(accounts, `${SEED_BEDROCK_NAME}.token`));
    expect(JSON.parse(readFileSync(account.tokenPath, "utf8"))).toEqual({ keyless: "true" });
    expect(statSync(account.tokenPath).mode & 0o777).toBe(0o600);
    expect(isKeyless(account)).toBe(true);
    expect(accountSubject(account.id)).toBe(`account:${ID}`);
    expect((await store.defaultAccount()).id).not.toBe(ID);
  });

  it("keeps it at every later boot, and puts back a role or Region that moved", async () => {
    const store = openStore(TEST_DB);
    const accounts = dir();
    await ensureSeedBedrock(store, { id: ID, roleArn: ROLE, region: "eu-west-2" }, accounts);
    expect(await ensureSeedBedrock(store, { id: ID, roleArn: ROLE, region: "eu-west-2" }, accounts)).toMatch(/as the chart names it/);
    await store.setAccountShape(ID, { providerSettings: { roleArn: ROLE, region: "us-east-1" }, modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5" } });
    expect(await ensureSeedBedrock(store, { id: ID, roleArn: ROLE, region: "eu-west-2" }, accounts)).toMatch(/put back/);
    expect(await store.getAccount(ID)).toMatchObject({ providerSettings: { roleArn: ROLE, region: "eu-west-2" }, modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5" } });
    expect((await store.listAccounts()).filter((a) => a.name === SEED_BEDROCK_NAME)).toHaveLength(1);
  });

  it("leaves another account at that id or that name as it is", async () => {
    const store = openStore(TEST_DB);
    await store.createAccount("Someone's", "/tokens/someone.token", { id: ID });
    expect(await ensureSeedBedrock(store, { id: ID, roleArn: ROLE, region: "eu-west-2" }, dir())).toMatch(/not Bedrock, so it is left/);
    expect((await store.getAccount(ID))!.provider).toBe("subscription");

    const other = openStore(TEST_DB);
    await other.createAccount(SEED_BEDROCK_NAME, "/tokens/named.token", { provider: "bedrock" });
    expect(await ensureSeedBedrock(other, { id: ID, roleArn: ROLE, region: "eu-west-2" }, dir())).toMatch(/another id/);
    expect(await other.getAccount(ID)).toBeNull();
  });
});
