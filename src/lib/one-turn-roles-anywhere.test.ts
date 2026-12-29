import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";

/*
 * AFK-11303: afk's own tool-less one-turn calls on a Bedrock account that
 * signs through IAM Roles Anywhere are signed by afk's server as
 * `cell:hub account:<id>`, as Check's turn is: the certificate is issued
 * first and traded once, as Check's is, then written mode 600 into a
 * directory of the call's own, which is gone once the call ends. On main
 * every such call was refused as a session outside a cell. The Agent SDK is
 * played, and reads what the call's helper file holds while the call runs;
 * Roles Anywhere is a stand-in answering CreateSession.
 */

const at = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "afk-one-turn-ra-"));
  process.env.AFK_SECRETS_DIR = path.join(dir, "secrets");
  return { dir, secrets: process.env.AFK_SECRETS_DIR };
});

const sdk = vi.hoisted(() => ({
  /** What each call's CLI was handed: its credential export, and the helper file it names as it stood while the call ran. */
  seen: [] as { exported: string | undefined; helper: string | null; mode: number | null; delivery: string | undefined }[],
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ options }: { options: { settings?: { awsCredentialExport?: string }; settingsDelivery?: string } }) => {
    const { existsSync, statSync } = require("node:fs") as typeof import("node:fs");
    const exported = options.settings?.awsCredentialExport;
    const helper = exported?.match(/'([^']*claude-aws-roles-anywhere\.json)'/)?.[1] ?? null;
    sdk.seen.push({ exported, helper, mode: helper && existsSync(helper) ? statSync(helper).mode & 0o777 : null, delivery: options.settingsDelivery });
    return {
      close: () => {},
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success", result: "an answer", total_cost_usd: 0 };
      },
    };
  },
}));

const { oneTurnOrWhy } = await import("./one-turn");
const { lineDeps } = await import("./one-turn-line");
const { judgeOn } = await import("./guardrails/research-check");
const { holdRolesAnywhereCertificate, forgetRolesAnywhereCertificates } = await import("./roles-anywhere-held");

lineDeps.memory = async () => null;

const tokenPath = path.join(mkdtempSync(path.join(at.dir, "account-")), "secret.json");
writeFileSync(tokenPath, JSON.stringify({ rolesAnywhere: "true" }), { mode: 0o600 });
/** A Roles Anywhere account with stand-in ARNs, which no test here takes to AWS. */
const account = {
  id: "acct-one-turn-ra",
  name: "Acme Bedrock",
  provider: "bedrock",
  tokenPath,
  providerSettings: {
    region: "eu-west-2",
    trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
    profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
    roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
  },
  modelMap: { sonnet: "eu.anthropic.claude-sonnet-4-6" },
} as unknown as Account;

/** A leaf the hub's certificate stands in for: EC P-256, from a CA of the test's own. */
function leaf(): { certificate: string; privateKey: string } {
  const dir = mkdtempSync(path.join(at.dir, "leaf-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-subj", "/CN=afk installation CA", "-days", "30", "-out", "ca.crt");
  openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "hub.key");
  openssl("req", "-new", "-key", "hub.key", "-subj", "/CN=cell:hub account:acct-one-turn-ra", "-out", "hub.csr");
  openssl("x509", "-req", "-in", "hub.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-out", "hub.crt");
  return { certificate: readFileSync(path.join(dir, "hub.crt"), "utf8"), privateKey: readFileSync(path.join(dir, "hub.key"), "utf8") };
}
const hubLeaf = leaf();

/** The installation's CA as a test plays it: issues the hub's certificate and holds it, as `hubCertificate` does. */
const issued: string[] = [];
const hubCertificate = async (accountId: string) => {
  issued.push(accountId);
  const c = { ...hubLeaf, notAfter: new Date(Date.now() + 20 * 3600_000).toISOString() };
  holdRolesAnywhereCertificate(accountId, c);
  return c;
};

/** Roles Anywhere's CreateSession as a stand-in answers it: an hour, or a refusal in AWS's words. */
const trades: string[] = [];
let refusal: { status: number; message: string } | "unreachable" | null = null;
const rolesAnywhereFetch = (async (url: string) => {
  trades.push(String(url));
  if (refusal === "unreachable") throw new TypeError("fetch failed");
  if (refusal) return new Response(JSON.stringify({ message: refusal.message }), { status: refusal.status });
  return new Response(JSON.stringify({ credentialSet: [{ credentials: { accessKeyId: "ASIASTANDIN", secretAccessKey: "stand-in-secret", sessionToken: "stand-in-token", expiration: new Date(Date.now() + 900_000).toISOString() } }] }));
}) as unknown as typeof fetch;
const deps = { hubCertificate, rolesAnywhereFetch };

/** Each call directory left under afk's secrets. */
const callDirs = () => (existsSync(path.join(at.secrets, "one-turn")) ? readdirSync(path.join(at.secrets, "one-turn")) : []);

afterEach(() => {
  sdk.seen.length = 0;
  refusal = null;
  trades.length = 0;
  issued.length = 0;
  forgetRolesAnywhereCertificates();
});
afterAll(() => rmSync(at.dir, { recursive: true, force: true }));

describe("afk's own one-turn calls on a Roles Anywhere account (AFK-11303)", () => {
  const calls = ["rest-verdict", "research-judge", "question-kind", "todo-kind", "todo-waits", "subject-form"] as const;
  it.each(calls)("%s is signed as the hub, with the certificate in a mode-600 file of the call's own, gone once it ends", async (call) => {
    const out = await oneTurnOrWhy({ call, prompt: "p", rubric: "r", model: "sonnet", account }, deps);
    expect(out).toEqual({ said: "an answer" });
    expect(issued).toEqual([account.id]);
    expect(trades).toEqual(["https://rolesanywhere.eu-west-2.amazonaws.com/sessions"]);
    const [seen] = sdk.seen;
    expect(seen.exported).toContain("--roles-anywhere");
    expect(path.dirname(path.dirname(seen.helper!))).toBe(path.join(at.secrets, "one-turn"));
    expect(seen.mode).toBe(0o600);
    // Its settings on the command line, as before SDK 0.3.345 deprecated leaving it unset (AFK-15171).
    expect(seen.delivery).toBe("argv");
    expect(existsSync(seen.helper!)).toBe(false);
    expect(callDirs()).toEqual([]);
  });

  it("gives the research judge's verdict back, where main said afk's judge could not be asked", async () => {
    expect(await judgeOn(account, undefined, undefined, undefined, undefined, deps)("p", () => {})).toBe("an answer");
  });

  it("fails at once naming the part of Roles Anywhere that refused, never as a session outside a cell, and starts no CLI", async () => {
    refusal = { status: 403, message: "Untrusted trust anchor" };
    const out = await oneTurnOrWhy({ call: "rest-verdict", prompt: "p", rubric: "r", model: "sonnet", account }, deps);
    expect(out).toEqual({ why: expect.stringContaining("(Untrusted trust anchor)") });
    expect(out).not.toEqual({ why: expect.stringContaining("serves only sessions in a cell") });
    expect(sdk.seen).toEqual([]);
    expect(callDirs()).toEqual([]);
  });

  it("says Roles Anywhere could not be reached where the trade never answers", async () => {
    refusal = "unreachable";
    const out = await oneTurnOrWhy({ call: "question-kind", prompt: "p", rubric: "r", model: "sonnet", account }, deps);
    expect(out).toEqual({ why: "IAM Roles Anywhere could not be reached to trade afk's certificate for Acme Bedrock: fetch failed" });
    expect(sdk.seen).toEqual([]);
  });

  it("fails saying why where the installation's CA issues nothing, and writes no file", async () => {
    const out = await oneTurnOrWhy(
      { call: "todo-kind", prompt: "p", rubric: "r", model: "sonnet", account },
      { ...deps, hubCertificate: async () => Promise.reject(new Error("the hub's OpenBao gave no token for the installation's CA")) },
    );
    expect(out).toEqual({ why: expect.stringContaining("the hub's OpenBao gave no token for the installation's CA") });
    expect(sdk.seen).toEqual([]);
    expect(callDirs()).toEqual([]);
  });

  it("leaves every other Bedrock credential's helpers where they were", async () => {
    const keyPath = path.join(path.dirname(tokenPath), "keys.json");
    writeFileSync(keyPath, JSON.stringify({ bearerToken: "stand-in-bearer-token-0000" }), { mode: 0o600 });
    const keyed = { ...account, id: "acct-one-turn-key", tokenPath: keyPath, providerSettings: { region: "eu-west-2" } } as unknown as Account;
    expect(await oneTurnOrWhy({ call: "todo-kind", prompt: "p", rubric: "r", model: "sonnet", account: keyed }, deps)).toEqual({ said: "an answer" });
    expect(issued).toEqual([]);
    expect(trades).toEqual([]);
    expect(sdk.seen).toEqual([{ exported: undefined, helper: null, mode: null, delivery: "argv" }]);
  });
});
