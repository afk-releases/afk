import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Account, ProviderSettings } from "./domain/clients";

/**
 * A hub's fixture seed's keyless Bedrock account (AFK-2146), made at the id
 * the chart names (`seed.bedrock`), so its tokens' subject is
 * `account:<id>` on every rebuild, which the AWS bootstrap's trust pins. It
 * signs in keyless (AFK-1073): its credential is the keyless mark alone, in
 * a file of its own under the accounts directory the board writes new
 * accounts to, and its settings name the role it assumes and its Region.
 * Never the board's default, and in no pool: whoever is given it in
 * Settings, or a proof, uses it.
 */

/** What the seed reads, from the chart's env. */
export interface SeedBedrock {
  id: string;
  roleArn: string;
  region: string;
}

/** The account's name on the board, and its file's. */
export const SEED_BEDROCK_NAME = "bedrock-keyless";

/** The keyless mark, as `readAccountSecret` reads a Bedrock account's file. */
const KEYLESS = `${JSON.stringify({ keyless: "true" })}\n`;

/** The store's calls the seed makes. */
export interface SeedBedrockStore {
  getAccount(id: string): Promise<Account | null>;
  listAccounts(): Promise<Account[]>;
  createAccount(name: string, tokenPath: string, shape: { id: string; provider: "bedrock"; providerSettings: ProviderSettings }): Promise<Account>;
  setAccountShape(id: string, shape: { providerSettings: ProviderSettings; modelMap: Record<string, string> }): Promise<Account | null>;
}

/**
 * The seed's Bedrock account from its env, or null where none is named, or
 * why one named is refused. All three or none.
 */
export function seedBedrockFrom(env: Record<string, string | undefined>): SeedBedrock | null | { error: string } {
  const id = env.AFK_SEED_BEDROCK_ACCOUNT_ID?.trim() ?? "";
  const roleArn = env.AFK_SEED_BEDROCK_ROLE_ARN?.trim() ?? "";
  const region = env.AFK_SEED_BEDROCK_REGION?.trim() ?? "";
  if (!id && !roleArn && !region) return null;
  if (!id || !roleArn || !region) return { error: "a keyless Bedrock account needs its id, its IAM role and its Region, all three" };
  // As the AWS bootstrap's trust takes the subject (bedrock_web_identity): account:<lowercase hex and dashes>.
  if (!/^[0-9a-f-]{1,64}$/.test(id)) return { error: `${id} is no account id the AWS trust takes: lowercase hex and dashes, as a UUID is` };
  if (!/^arn:aws[a-z-]*:iam::\d{12}:role\/\S+$/.test(roleArn)) return { error: `${roleArn} is no IAM role's ARN` };
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) return { error: `${region} is no AWS Region` };
  return { id, roleArn, region };
}

/**
 * Make the account where it isn't on the board, and put its role and Region
 * back where they differ. Returns what it did, for the seed's log; throws
 * nothing for a board that holds something else at that id or name, which
 * it leaves as it is and says so.
 */
export async function ensureSeedBedrock(store: SeedBedrockStore, want: SeedBedrock, accountsDir: string): Promise<string> {
  const file = path.join(/*turbopackIgnore: true*/ accountsDir, `${SEED_BEDROCK_NAME}.token`);
  const have = await store.getAccount(want.id);
  if (have) {
    if (have.provider !== "bedrock") return `account ${want.id} is already on the board and is not Bedrock, so it is left as it is`;
    if (have.providerSettings.roleArn === want.roleArn && have.providerSettings.region === want.region) return `keyless Bedrock account ${want.id} is as the chart names it`;
    await store.setAccountShape(want.id, {
      providerSettings: { ...have.providerSettings, roleArn: want.roleArn, region: want.region },
      modelMap: have.modelMap,
    });
    return `keyless Bedrock account ${want.id} put back to ${want.roleArn} in ${want.region}`;
  }
  if ((await store.listAccounts()).some((a) => a.name === SEED_BEDROCK_NAME)) {
    return `an account named ${SEED_BEDROCK_NAME} is already on the board at another id, so no keyless Bedrock account is made at ${want.id}`;
  }
  if (!existsSync(/*turbopackIgnore: true*/ file)) {
    mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, KEYLESS, { mode: 0o600 });
  }
  await store.createAccount(SEED_BEDROCK_NAME, file, {
    id: want.id,
    provider: "bedrock",
    providerSettings: { roleArn: want.roleArn, region: want.region },
  });
  return `keyless Bedrock account ${SEED_BEDROCK_NAME} made at ${want.id}, as ${want.roleArn} in ${want.region}`;
}
