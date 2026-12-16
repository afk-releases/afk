import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Account } from "./domain/clients";
import { holdRolesAnywhereCertificate } from "./roles-anywhere-held";
import { minimalLaunch } from "./shell-env";

/* AFK-2634: afk's server signs with its own `cell:hub` certificate only for
   a call that names a directory of its own: Check's turn, or one of afk's
   own tool-less one-turn calls (AFK-11303). Any other launch made with no
   session (the model catalogue, a role's minimal launch) is refused, as a
   session outside a cell is, even once Check has issued the certificate. */
describe("a minimal launch on a Roles Anywhere account", () => {
  it("is refused unless it is hub-signed, which writes the trust into the call's own directory", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-minimal-ra-"));
    const tokenPath = path.join(dir, "secret.json");
    writeFileSync(tokenPath, JSON.stringify({ rolesAnywhere: "true" }), { mode: 0o600 });
    const account = {
      id: "acct-minimal-ra",
      name: "Northwind",
      provider: "bedrock",
      tokenPath,
      providerSettings: {
        region: "eu-west-2",
        trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
        profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
        roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
      },
      modelMap: {},
    } as unknown as Account;
    holdRolesAnywhereCertificate(account.id, { certificate: "certificate", privateKey: "key", notAfter: new Date(Date.now() + 20 * 3600_000).toISOString() });
    await expect(minimalLaunch(account)).rejects.toThrow(/serves only sessions in a cell/);
    const turn = path.join(dir, "turn");
    expect((await minimalLaunch(account, { dir: turn })).settings.awsCredentialExport).toContain(path.join(turn, "claude-aws-roles-anywhere.json"));
  });
});
