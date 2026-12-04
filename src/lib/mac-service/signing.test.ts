import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getMacJob } from "../store/bound/macs";
import { writeDeliverySecret } from "../delivery/secrets";
import { makeSigningKey, signingKeyPublic } from "../delivery/signing-key";
import { createClient } from "../store/bound/clients";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { hello, poll, poolView, reportTask, serveDevice, submit } from "./coordinator";
import { join } from "./joining";
import { checkCertificate, describeIdentity, makeKeyAndCsr, profileSummary, readIdentity, signingMaterial } from "./signing";
import { readAscKey } from "../delivery/asc-key";
import { closeTill, onTill, requestTill, tillStill } from "./tills";
import { mintJoinCode } from "./tokens";
import type { MacReport } from "./types";

/**
 * Signing and tills on the Mac service (AFK-645): an identity whose key is
 * born in the store and leaves it only for one running job's Mac, once;
 * and a till leased as a printer is, one session at a time.
 */

const report = (over: Partial<MacReport> = {}): MacReport => ({
  name: "MacBook Pro",
  model: null,
  memoryGb: 48,
  host: "127.0.0.1",
  local: true,
  agentVersion: "test",
  buildSlots: 1,
  simSlots: 1,
  xcodes: [{ version: "26.3" }],
  runtimes: [],
  deviceTypes: [],
  devices: [],
  network: [],
  roles: ["vm", "simulator", "device", "peripheral"],
  leaseUsers: false,
  unready: null,
  ...over,
});

/** A certificate for the key, as Apple would issue one: self-signed here, base64 DER. */
function issue(key: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-issue-"));
  try {
    writeFileSync(path.join(dir, "key.pem"), key, { mode: 0o600 });
    const pem = execFileSync("openssl", ["req", "-new", "-x509", "-key", path.join(dir, "key.pem"), "-subj", "/CN=Apple Distribution: Test (TEAM123456)", "-days", "2"], { cwd: dir }).toString();
    return pem.replace(/-----[A-Z ]+-----|\s+/g, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A provisioning profile's shape: a plist inside a signature. */
const profile = (name: string, uuid: string) =>
  Buffer.concat([
    Buffer.from([0x30, 0x80, 0x06, 0x09]),
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Name</key><string>${name}</string><key>UUID</key><string>${uuid}</string>` +
        `<key>TeamIdentifier</key><array><string>TEAM123456</string></array><key>Entitlements</key><dict><key>application-identifier</key><string>TEAM123456.com.example.till</string></dict>` +
        `<key>ExpirationDate</key><date>2027-10-13T00:00:00Z</date></dict></plist>`,
    ),
    Buffer.from([0x00, 0x00]),
  ]).toString("base64");

describe("an identity whose key never leaves the store", () => {
  it("is a key and a CSR, then a certificate checked against that key, with its profiles", async () => {
    const { key, csr } = await makeKeyAndCsr("afk test distribution");
    expect(csr).toMatch(/BEGIN CERTIFICATE REQUEST/);
    expect(() => readIdentity(JSON.stringify({ key }), "DEV_SIGNING")).toThrow(/no certificate yet/);
    const certificate = issue(key);
    expect(checkCertificate(key, certificate).subject).toContain("Apple Distribution: Test");
    const other = await makeKeyAndCsr("another");
    expect(() => checkCertificate(other.key, certificate)).toThrow(/not issued for this identity's key/);
    const p = profile("Till App Store afk", "UUID-1");
    expect(profileSummary(p)).toEqual({ name: "Till App Store afk", uuid: "UUID-1", team: "TEAM123456", appId: "TEAM123456.com.example.till", expires: "2027-10-13T00:00:00Z" });
    const held = { key, certificate, profiles: JSON.stringify([p]) };
    expect(readIdentity(held, "till-distribution")).toEqual({ key, certificate, profiles: [p] });
    expect(readIdentity({ value: JSON.stringify({ key, certificate, profiles: [p] }) }, "copied")).toEqual({ key, certificate, profiles: [p] });
    const said = describeIdentity(held);
    expect(said).toMatchObject({ key: "held", profiles: [{ name: "Till App Store afk" }] });
    expect(JSON.stringify(said)).not.toContain("PRIVATE KEY");
  });

  it("reads App Store Connect's key as fields, or as the one line a Do pasted", () => {
    const b64 = "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg".padEnd(200, "A");
    const line = readAscKey({ value: `ABC123DEF4 69a6de7f-0000-47e3-e053-5b8c7c11a4d1 ${b64}` }, "asc-key");
    expect(line.keyId).toBe("ABC123DEF4");
    expect(line.issuerId).toBe("69a6de7f-0000-47e3-e053-5b8c7c11a4d1");
    expect(line.p8).toMatch(/^-----BEGIN PRIVATE KEY-----\n.{64}\n/);
    expect(readAscKey({ keyId: "K", issuerId: "I", p8: "P" }, "x")).toEqual({ keyId: "K", issuerId: "I", p8: "P" });
    expect(() => readAscKey({ value: "nonsense" }, "asc-key")).toThrow(/not an App Store Connect key/);
  });
});

describe("a signing job's material", () => {
  it("goes once, to the Mac running the job, and to nobody else", async () => {
    const a = await join(mintJoinCode().code);
    await hello(a.macId, report(), []);
    const client = `client-${randomUUID().slice(0, 8)}`;
    const { key } = await makeKeyAndCsr("afk test");
    const p = profile("Till App Store afk", "UUID-2");
    const identity = await writeDeliverySecret(client, "till-distribution", { key, certificate: issue(key), profiles: JSON.stringify([p]) });
    const ascKey = await writeDeliverySecret(client, "asc-key", { value: `ABC123DEF4 69a6de7f-0000-47e3-e053-5b8c7c11a4d1 ${"A".repeat(120)}` });
    const seed = await writeDeliverySecret(client, "bundle-key", { value: "seed signing key" });
    const job = await submit({
      kind: "build",
      sessionId: null,
      label: "TestFlight · com.example.till build 2",
      needs: { mac: a.macId },
      spec: { repo: { slug: "p", name: "r", remotePath: "/git/p/r.git" }, ref: "abc1234", signing: { source: "delivery", identity, ascKey, files: { SEED_KEY_FILE: seed } }, archive: { buildNumber: "2", upload: false } },
    });
    await expect(signingMaterial(a.macId, job.id)).rejects.toThrow(/not running/);
    const handed = await poll(a.macId, 0);
    expect(handed).toEqual([expect.objectContaining({ type: "run", job: expect.objectContaining({ id: job.id }) })]);
    // The job as an agent receives it names where its identity is, never the identity.
    expect(JSON.stringify(handed)).not.toContain("PRIVATE KEY");

    const b = await join(mintJoinCode().code);
    await hello(b.macId, report({ name: "Mac mini" }), []);
    await expect(signingMaterial(b.macId, job.id)).rejects.toThrow(/not this Mac's/);

    const material = await signingMaterial(a.macId, job.id);
    expect(material).toMatchObject({ key, profiles: [p], ascKey: { keyId: "ABC123DEF4" }, files: { SEED_KEY_FILE: Buffer.from("seed signing key").toString("base64") } });
    await expect(signingMaterial(a.macId, job.id)).rejects.toThrow(/fetched already/);
  });

  it("writes an Ed25519 key signing_key made as the file a target names (AFK-2274)", async () => {
    const a = await join(mintJoinCode().code);
    await hello(a.macId, report(), []);
    const client = `client-${randomUUID().slice(0, 8)}`;
    const { key } = await makeKeyAndCsr("afk test");
    const identity = await writeDeliverySecret(client, "till-distribution", { key, certificate: issue(key), profiles: JSON.stringify([]) });
    const ascKey = await writeDeliverySecret(client, "asc-key", { value: `ABC123DEF4 69a6de7f-0000-47e3-e053-5b8c7c11a4d1 ${"A".repeat(120)}` });
    const made = makeSigningKey();
    const bundleKey = await writeDeliverySecret(client, "bundle-signing", { value: made.pem }, { create: true });
    const job = await submit({
      kind: "build",
      sessionId: null,
      label: "TestFlight · com.example.till build 3",
      needs: { mac: a.macId },
      spec: { repo: { slug: "p", name: "r", remotePath: "/git/p/r.git" }, ref: "abc1234", signing: { source: "delivery", identity, ascKey, files: { BUNDLE_SIGNING_KEY_FILE: bundleKey } }, archive: { buildNumber: "3", upload: false } },
    });
    await poll(a.macId, 0);
    const material = (await signingMaterial(a.macId, job.id)) as { files: Record<string, string> };
    const pem = Buffer.from(material.files.BUNDLE_SIGNING_KEY_FILE, "base64").toString("utf8");
    expect(signingKeyPublic({ value: pem }, "bundle-signing")).toEqual(made.public);
  });
});

describe("a till lease", () => {
  const till = { kind: "till" as const, name: "Shop spare", model: "iPhone 11", id: "E145B21B-ECED-564E-8707-0DA09DC5FC8A", state: "paired" };

  it("is leased at once on the Mac it is paired with, one session at a time, and acts on it through that Mac", async () => {
    const m = await join(mintJoinCode().code);
    await hello(m.macId, report({ network: [till] }), []);
    // Two sessions of the client the till serves (AFK-4143).
    const client = await createClient(`Till fixture client ${randomUUID().slice(0, 8)}`);
    const product = await createProduct(`Till fixture ${randomUUID().slice(0, 8)}`, { clientId: client.id });
    const [sessionA, sessionB] = [(await createSession("product", product.id, "Explore")).id, (await createSession("product", product.id, "Explore")).id];
    await serveDevice(m.macId, till, client.id);
    const first = await requestTill(sessionA, "shop spare");
    expect(first).toMatchObject({ kind: "till", state: "leased", macId: m.macId, result: { till: "Shop spare", device: till.id, model: "iPhone 11" } });
    const second = await requestTill(sessionB, "Shop spare");
    expect(second.state).toBe("queued");
    expect((await poolView()).macs.find((x) => x.id === m.macId)!.waiting).toEqual([expect.objectContaining({ id: second.id, line: "next for Shop spare" })]);
    await expect(onTill(sessionB, { op: "launch", bundleId: "com.example.till" })).rejects.toThrow(/no till leased/);

    const launching = onTill(sessionA, { op: "launch", bundleId: "com.example.till" });
    const answer = async (result: Record<string, unknown>) => {
      for (let i = 0; i < 40; i++) {
        const task = (await poll(m.macId, 0)).find((c) => c.type === "task");
        if (task && task.type === "task") {
          reportTask(m.macId, task.taskId, { ok: true, result });
          return task;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("no task");
    };
    expect(await answer({ launched: "com.example.till" })).toMatchObject({ action: "till", args: { device: till.id, op: "launch", bundleId: "com.example.till" } });
    expect(await launching).toMatchObject({ lease: first.id, till: "Shop spare", launched: "com.example.till" });

    const png = Buffer.from("png bytes");
    const still = tillStill((await getMacJob(first.id))!);
    expect(await answer({ png: png.toString("base64"), at: "2026-10-13T12:00:00Z", via: "pymobiledevice3 11.29.0" })).toMatchObject({ args: { op: "screenshot" } });
    expect((await still).png.equals(png)).toBe(true);
    // A second viewer within moments shares it, and asks the Mac for nothing.
    expect((await tillStill((await getMacJob(first.id))!)).png.equals(png)).toBe(true);

    expect(await closeTill(sessionA)).toEqual(["Shop spare"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(await getMacJob(second.id)).toMatchObject({ state: "leased", macId: m.macId });
    await closeTill(sessionB);
  });
});
