import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Account } from "../domain/clients";
import { certificateKey, claudeRoute, gatewayOrders, privateKeyKey, writeGatewayCredentials } from "./orders";
import { gatewayLaunch } from "./launch";
import { claudeAccountKey, recordWritten, writtenCredentials } from "./written";
import { openBaoIssueRefusal } from "./openbao-pki.fixture";
import { dueRenewal, rolesAnywhereSubject } from "./roles-anywhere-pki";

const dir = mkdtempSync(join(tmpdir(), "afk-gw-roles-anywhere-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
/** A certificate's date in openssl's form, read off the test's clock rather than the machine's, so a run with the clock moved ahead issues as the moved clock reads (Verification standard 2.2). */
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-subj", "/CN=afk installation CA", "-not_before", stamp(Date.now() - 60_000), "-not_after", stamp(Date.now() + 30 * 86_400_000), "-out", "ca.crt");

/**
 * What the installation's CA issues for one subject: a day's leaf and its own key, as OpenBao's PKI answers.
 * openssl refuses a common name past X.509's 64 characters, which a cell's with a UUID id is (86), so this
 * stand-in cuts it there; OpenBao issues it whole, and Roles Anywhere takes one up to 256 (AFK-11351).
 */
function issue(cn: string): { certificate: string; private_key: string } {
  openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "leaf.key");
  openssl("req", "-new", "-key", "leaf.key", "-subj", `/CN=${cn.slice(0, 64)}`, "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-not_before", stamp(Date.now() - 60_000), "-not_after", stamp(Date.now() + 86_400_000), "-out", "leaf.crt");
  return { certificate: readFileSync(join(dir, "leaf.crt"), "utf8"), private_key: readFileSync(join(dir, "leaf.key"), "utf8") };
}

/**
 * An AWS access key as AWS writes one: its field names, or a key id whole (AKIA or ASIA and 16 more of A-Z and 0-9).
 * Bare AKIA or ASIA turns up by chance in a fresh certificate's base64, or the test directory's random name (AFK-13795).
 */
const awsKey = /aws_access_key_id|aws_secret_access_key|accessKeyId|\b(AKIA|ASIA)[A-Z0-9]{16}\b/;

const trust = {
  trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
  profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
  roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
};

describe("a Bedrock account on IAM Roles Anywhere, through a cell's gateway (AFK-2634)", () => {
  it("writes a certificate for the client's cell and no AWS key, signs with the cell agent's trade, and renews the certificate", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell, reportCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { setPool } = await import("../store/bound/pools");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const tag = Math.random().toString(36).slice(2, 8);
    writeFileSync(join(dir, `ra-${tag}.json`), JSON.stringify({ rolesAnywhere: "true" }));
    // A UUID, as a cell's id is once it joins (AFK-11351).
    const cell = await addCell(randomUUID(), "Test cell");
    const client = await createClient(`Roles Anywhere ${tag}`);
    const acct = await createAccount(`RA ${tag}`, join(dir, `ra-${tag}.json`), { provider: "bedrock", providerSettings: { region: "eu-west-2", ...trust } });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: acct.id }]);
    const report = (said: { rolesAnywhere?: boolean }) =>
      reportCell(cell.id, {
        name: "Test cell",
        provider: null,
        cluster: null,
        poolType: null,
        sessionBudget: 2,
        chartVersion: null,
        agentVersion: null,
        architectures: [],
        environments: null,
        gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), accountSlots: true, bedrockSlots: true, ...said },
      });
    const writes: { path: string; data: Record<string, string> }[] = [];
    const issued: { cn: string; purpose: string; cell: string }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(init.body as string) : {};
      if (url.endsWith("/auth/jwt-cells/login")) {
        const claims = JSON.parse(Buffer.from(String(body.jwt).split(".")[1], "base64url").toString());
        return new Response(JSON.stringify({ auth: { client_token: `hvs.${body.role}.${claims.cell}` } }), { status: 200 });
      }
      if (url.includes("/v1/pki-gateway/issue/gateway")) {
        const [, role, cellClaim] = String((init.headers as Record<string, string>)["x-vault-token"]).split(".");
        issued.push({ cn: body.common_name, purpose: role, cell: cellClaim });
        // As the PKI role does: only the JWT's own cell's subject.
        const refused = openBaoIssueRefusal(body);
        if (refused) return new Response(JSON.stringify({ errors: [refused] }), { status: 400 });
        if (role !== "gateway-pki" || !String(body.common_name).startsWith(`cell:${cellClaim} account:`)) return new Response("{}", { status: 403 });
        return new Response(JSON.stringify({ data: issue(body.common_name) }), { status: 200 });
      }
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.slice(url.indexOf("/v1/gateway/data/") + 17), data: body.data });
      return new Response("{}", { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const dispatch = (a: Account) =>
      writeGatewayCredentials({
        clientId: client.id,
        productId: null,
        productSlug: null,
        job: "do",
        account: a,
        credentials: {},
        byAccount: true,
        bedrockByAccount: true,
        rolesAnywhere: true,
      });
    try {
      // Its route holds no secret: only the trust the cell agent trades with.
      expect(claudeRoute(acct)).toEqual({ kind: "bedrock", region: "eu-west-2", property: "rolesAnywhere", trust });

      // An agent older than the route never gets a slot it would sign with as a key file, and a dispatch says why.
      await report({});
      await expect(
        writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: acct, credentials: {}, byAccount: true, bedrockByAccount: true }),
      ).rejects.toThrow(/older than that/);
      const older = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
      expect(older.bedrock).toEqual([]);
      expect(writes).toEqual([]);

      // An agent that says it signs through Roles Anywhere: the poll writes the account's slot, a certificate for the client's own cell.
      await report({ rolesAnywhere: true });
      const key = claudeAccountKey(client.id, acct.id);
      const c = (await gatewayOrders(cell.id)).clients.find((x) => x.id === client.id)!;
      expect(issued.at(-1)).toEqual({ cn: rolesAnywhereSubject(cell.id, acct.id), purpose: "gateway-pki", cell: cell.id });
      expect(c.bedrock).toEqual([
        {
          account: acct.id,
          entry: {
            host: "bedrock-runtime.eu-west-2.amazonaws.com",
            mode: "inspect",
            sigv4: { service: "bedrock", region: "eu-west-2", credential: certificateKey(key), rolesAnywhere: { privateKey: privateKeyKey(key), ...trust } },
          },
        },
      ]);
      const credentials = (await gatewayOrders(cell.id)).credentials.filter((x) => x.key.startsWith(key));
      expect(credentials.map((x) => [x.key, x.property])).toEqual([
        [certificateKey(key), "certificate"],
        [privateKeyKey(key), "privateKey"],
      ]);
      const slot = writes.find((w) => w.path.endsWith(`/claude-accounts/${acct.id}`))!;
      expect(Object.keys(slot.data).sort()).toEqual(["certificate", "privateKey"]);
      expect(slot.data.certificate).toContain("BEGIN CERTIFICATE");

      // A dispatch writes the same slot afresh, and its pod is sent unsigned through the proxy, holding nothing.
      const at = writes.length;
      const d = await dispatch(acct);
      expect(d.byAccount).toBe(true);
      expect(writes.slice(at).map((w) => w.path)).toEqual([expect.stringMatching(new RegExp(`/claude-accounts/${acct.id}$`))]);
      const launch = await gatewayLaunch(acct, join(dir, "pod"), d.route, { model: "http://gw:8080" });
      expect(launch.env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-2", CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1" });
      expect(launch.routed).toBe(true);
      for (const held of [/BEGIN|PRIVATE/, awsKey]) expect(JSON.stringify(launch)).not.toMatch(held);

      // No AWS access key is written to OpenBao on this route, at any step.
      expect(JSON.stringify(writes)).not.toMatch(awsKey);

      // A certificate with less than a third of its day left is issued again and rewritten at the next poll.
      const recorded = (await writtenCredentials())[key];
      expect(dueRenewal(recorded.notAfter)).toBe(false);
      await recordWritten(key, { ...recorded, notAfter: new Date(Date.now() + 3 * 3600_000).toISOString() });
      const issues = issued.length;
      const writesBefore = writes.length;
      await gatewayOrders(cell.id);
      expect(issued.length).toBe(issues + 1);
      expect(writes.length).toBe(writesBefore + 1);
      expect(dueRenewal((await writtenCredentials())[key].notAfter)).toBe(false);
      // And one with most of its day left is left as it is.
      await gatewayOrders(cell.id);
      expect(issued.length).toBe(issues + 1);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });

  it("tells an AWS access key from AKIA or ASIA inside a certificate's base64 (AFK-13795)", () => {
    expect("AKIAIOSFODNN7EXAMPLE").toMatch(awsKey);
    expect(JSON.stringify({ aws_access_key_id: "x" })).toMatch(awsKey);
    expect(JSON.stringify({ accessKeyId: "x" })).toMatch(awsKey);
    // A PEM line with both inside a run of base64, as a fresh certificate or key can hold.
    expect(JSON.stringify({ certificate: "-----BEGIN CERTIFICATE-----\nMIIBrDCCAVOgAKIAwIBAgIUJ/u1pASIAixtUwz3OepHHNdwX33BhT8wCgYIKoZIzj0EAwIw\n" })).not.toMatch(awsKey);
  });

  it("asks the installation's CA for every subject afk mints in a form OpenBao issues, the hub's and a cell's with a UUID id (AFK-11351)", async () => {
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const { issueRolesAnywhereCertificate } = await import("./roles-anywhere-pki");
    const asked: Record<string, unknown>[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(init.body as string) : {};
      if (url.endsWith("/auth/jwt-cells/login")) return new Response(JSON.stringify({ auth: { client_token: "hvs.pki" } }), { status: 200 });
      if (url.includes("/v1/pki-gateway/issue/gateway")) {
        asked.push(body);
        const refused = openBaoIssueRefusal(body);
        if (refused) return new Response(JSON.stringify({ errors: [refused] }), { status: 400 });
        return new Response(JSON.stringify({ data: issue(body.common_name) }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    try {
      const account = randomUUID();
      for (const cell of ["hub", randomUUID()]) {
        const held = await issueRolesAnywhereCertificate(cell, cell === "hub" ? "hub" : "client-1", account);
        expect(held.certificate).toContain("BEGIN CERTIFICATE");
      }
      expect(asked.map((b) => b.common_name)).toEqual([`cell:hub account:${account}`, expect.stringMatching(/^cell:[0-9a-f-]{36} account:/)]);
      expect(asked.every((b) => b.exclude_cn_from_sans === true)).toBe(true);
      // Without the flag a cell's subject is one label past 63 characters, which OpenBao refuses as it did in the kind copy.
      expect(openBaoIssueRefusal({ common_name: asked[1].common_name })).toMatch(/^idna: invalid label/);
      expect(openBaoIssueRefusal({ common_name: asked[0].common_name })).toBeNull();
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});
