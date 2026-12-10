import { describe, expect, it, vi } from "vitest";

/**
 * Where a connection's credential is a file under afk's own secrets (a tier,
 * staging), the fields beside its key name where it reaches and make no rule,
 * while its key still does (AFK-8220).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-redaction-rules-"));
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

/** afk's own secrets as OpenBao would hold them in memory, set by a test. */
const own = vi.hoisted(() => ({ held: [] as [string, Record<string, string>][] }));
vi.mock("./openbao", async (actual) => ({ ...(await actual<typeof import("./openbao")>()), afkOwnSecrets: () => own.held }));

/** A readdir a test holds, as a cold volume would; every other readdir is the real one. */
const slow = vi.hoisted(() => ({ hold: null as null | { entered: () => void; release: Promise<void> } }));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const readdir = (async (...args: Parameters<typeof real.readdir>) => {
    const hold = slow.hold;
    if (hold) {
      slow.hold = null;
      hold.entered();
      await hold.release;
    }
    return real.readdir(...args);
  }) as typeof real.readdir;
  return { ...real, default: { ...real, readdir }, readdir };
});

const { writeFileSync, mkdirSync, symlinkSync, rmSync } = await import("node:fs");
const path = await import("node:path");
const { writeConnectionCredential } = await import("./connections/credential");
const { redactText } = await import("./redaction");
const { currentRules, forgetRules, SECRET_FILE_MAX_BYTES } = await import("./redaction-rules");
const { log } = await import("./log");
const { SECRETS_DIR } = await import("./repo-path");

/** A token in letters and digits, built here so no fake in this file has a real one's shape. */
const TOKEN = `tok${"a1b2c3d4".repeat(4)}`;

async function redacted(text: string): Promise<string> {
  forgetRules();
  return redactText(text, await currentRules()).text;
}

describe("a connection's record held as a file", () => {
  it("makes no rule of a GitHub connection's installation, owner or repos", async () => {
    await writeConnectionCredential("client-a", "conn-github", { installationId: "123456789012345678901", owner: "acme-2024", repos: "acme-2024/payments-api, acme-2024/ledger-service-v2" });
    const text = "Mirror of acme-2024/payments-api and acme-2024/ledger-service-v2 on GitHub, installation 123456789012345678901";
    expect(await redacted(text)).toBe(text);
  });

  it("still makes a rule of an Atlassian token", async () => {
    await writeConnectionCredential("client-a", "conn-jira", { token: TOKEN, email: "svc-afk2024@acme.example" });
    expect(await redacted(`Basic ${TOKEN} here`)).not.toContain(TOKEN);
  });

  it("still makes a rule of a pasted key's field that shares a binding field's name", async () => {
    const key = `${TOKEN}q7`;
    await writeConnectionCredential("client-a", "conn-pasted", { owner: key, region: "eu" });
    expect(await redacted(`key ${key} here`)).not.toContain(key);
  });

  it("is read whole where it isn't a record", async () => {
    const file = path.join(SECRETS_DIR, "connections", "client-a", "conn-odd.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `not json ${TOKEN}x9`);
    expect(await redacted(`a ${TOKEN}x9 here`)).not.toContain(`${TOKEN}x9`);
  });

  it("leaves afk's other secrets read as before", async () => {
    writeFileSync(path.join(SECRETS_DIR, "some-key.json"), JSON.stringify({ owner: "acme-2024/payments-api" }));
    expect(await redacted("see acme-2024/payments-api")).not.toContain("acme-2024/payments-api");
  });
});

describe("a secret file past the old bounds (AFK-8985)", () => {
  it("is read six folders deep, and through a link back up once", async () => {
    const deep = path.join(SECRETS_DIR, "a", "b", "c", "d", "e", "f");
    mkdirSync(deep, { recursive: true });
    // A value no earlier test makes a rule, so only reading this file redacts it.
    const held = `deep${"e5f6g7h8".repeat(4)}`;
    expect(await redacted(`a ${held} here`)).toBe(`a ${held} here`);
    writeFileSync(path.join(deep, "nested.key"), held);
    symlinkSync(SECRETS_DIR, path.join(deep, "up"));
    expect(await redacted(`a ${held} here`)).not.toContain(held);
  });

  it("past SECRET_FILE_MAX_BYTES is named in the log once, by path and size, and not read", async () => {
    const warn = vi.spyOn(log, "warn");
    const file = path.join(SECRETS_DIR, "large.pem");
    // Read, its run would be a rule, as "leaves afk's other secrets read as before" shows; the patterns alone leave it.
    const held = "acme-2025/large-file-only";
    writeFileSync(file, `${held}\n${"#".repeat(SECRET_FILE_MAX_BYTES)}`);
    expect(await redacted(`see ${held}`)).toBe(`see ${held}`);
    await redacted("again");
    const said = warn.mock.calls.filter(([, m]) => String(m).includes(file));
    expect(said).toHaveLength(1);
    expect(said[0][1]).toBe(`${file} (${SECRET_FILE_MAX_BYTES + held.length + 1} bytes) is past ${SECRET_FILE_MAX_BYTES} bytes, so redaction didn't read it: what it holds isn't taken out of transcripts or exports`);
    warn.mockRestore();
  });
});

describe("afk's GitHub App (AFK-12364)", () => {
  const app = {
    appId: 1234567,
    slug: "afk-fixture-2024-landings",
    name: "afk fixture 2024 landings",
    htmlUrl: "https://github.com/apps/afk-fixture-2024-landings",
    clientId: "Iv23liFixture2024abcdef",
    owner: "acme-2024",
    pem: `-----BEGIN FIXTURE KEY-----\nMIIEpQ${"k9Lm3Np7".repeat(8)}\n-----END FIXTURE KEY-----\n`,
    clientSecret: `cs${"f1e2d3c4".repeat(5)}`,
    webhookSecret: `wh${"b5a6c7d8".repeat(3)}`,
    createdAt: "2026-11-30T10:20:36.179Z",
  };
  const shown = "Pushed through afk's GitHub App afk-fixture-2024-landings (https://github.com/apps/afk-fixture-2024-landings), client Iv23liFixture2024abcdef";
  const keyRun = `MIIEpQ${"k9Lm3Np7".repeat(8)}`;

  it("as a file, makes no rule of its slug, name, URL or client id, and still one of its key and secrets", async () => {
    const file = path.join(SECRETS_DIR, "github-app.json");
    writeFileSync(file, JSON.stringify(app, null, 2));
    try {
      expect(await redacted(shown)).toBe(shown);
      for (const secret of [keyRun, app.clientSecret, app.webhookSecret]) expect(await redacted(`a ${secret} here`)).not.toContain(secret);
    } finally {
      rmSync(file);
    }
  });

  it("in OpenBao, the same", async () => {
    own.held = [["afk/app/github", { json: JSON.stringify(app) }]];
    try {
      expect(await redacted(shown)).toBe(shown);
      for (const secret of [keyRun, app.clientSecret, app.webhookSecret]) expect(await redacted(`a ${secret} here`)).not.toContain(secret);
    } finally {
      own.held = [];
    }
  });

  it("is read whole where it isn't a record", async () => {
    const file = path.join(SECRETS_DIR, "github-app.json");
    writeFileSync(file, `not json ${app.slug}`);
    try {
      expect(await redacted(`see ${app.slug}`)).not.toContain(app.slug);
    } finally {
      rmSync(file);
    }
  });
});

describe("a slow volume (AFK-13621)", () => {
  it("parks the walk on a held readdir, leaving the thread free, and gathers once it answers", async () => {
    const value = `slow${"h1j2k3l4".repeat(4)}`;
    writeFileSync(path.join(SECRETS_DIR, "slow.key"), value);
    let release!: () => void;
    let inside = false;
    const entered = new Promise<void>((resolve) => {
      slow.hold = { entered: () => ((inside = true), resolve()), release: new Promise<void>((r) => (release = r)) };
    });
    forgetRules();
    let settled = false;
    const gathering = currentRules().then((rules) => ((settled = true), rules));
    await Promise.race([entered, gathering]);
    slow.hold = null;
    expect(inside).toBe(true);
    const pendingAtTimer = await new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled), 0));
    expect(pendingAtTimer).toBe(true);
    release();
    expect(redactText(`a ${value} here`, await gathering).text).not.toContain(value);
  });
});
