import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { driverIsCopyAdmin, driverOf, egressEntryDigest, environmentJoinOf, isStagingHub, readEnvironmentJoinCode, readEnvironmentToken, readReplayCopySeal, replayCopyDigest, standardCopyDigest, takesDriver, unsealedEgressRefusal } from "./environment-driver";
import { PROOF_KIND, STEPS_KIND, environmentKey, mintEnvironmentJoinCode, mintEnvironmentToken, mintReplayCopySeal } from "./environment-token";
import { mintGatewayToken, readGatewayToken, signWithGatewayKey } from "./token";

/*
 * An environment's driver token (AFK-1367): the hub signs it for one host,
 * and the environment takes it with the hub's public key, for its own host
 * alone. It shares the gateway's key with sessions' tokens, so neither kind
 * may ever be read as the other.
 */

const HOST = "integration-fixture.cell.afk.example.com";
const now = Date.parse("2026-10-19T20:00:00Z");

describe("an environment's driver token (AFK-1367)", () => {
  it("names one host and is read back only with this hub's key, before it expires", () => {
    const token = mintEnvironmentToken(HOST, now);
    expect(token).toMatch(/^afkenv1\.integration-fixture\.cell\.afk\.example\.com\.\d+\.\d+\.[0-9a-f]+$/);
    expect(readEnvironmentToken(token, environmentKey(), now)).toMatchObject({ host: HOST });
    expect(readEnvironmentToken(token.replace("integration-fixture", "integration-other"), environmentKey(), now)).toBeNull();
    expect(readEnvironmentToken(token, environmentKey(), now + 25 * 3600_000)).toBeNull();
    expect(readEnvironmentToken(token, "not a key", now)).toBeNull();
    expect(environmentKey()).not.toMatch(/[\s,]/);
  });

  it("refuses a body that claims more than a day, though the hub signed it", () => {
    const iat = Math.floor(now / 1000);
    const body = `afkenv1.${HOST}.${iat}.${iat + 30 * 24 * 3600}`;
    expect(readEnvironmentToken(`${body}.${signWithGatewayKey(body)}`, environmentKey(), now)).toBeNull();
  });

  it("is never read as a session's gateway token, nor one of those as this, though one key signs both", () => {
    const env = mintEnvironmentToken(HOST, now);
    const session = mintGatewayToken({ session: "s1", client: "c1", product: "p1", job: "do" }, now);
    expect(readGatewayToken(env, now)).toBeNull();
    expect(readGatewayToken(env.replace(/^afkenv1\./, "afkgw1."), now)).toBeNull();
    expect(readEnvironmentToken(session, environmentKey(), now)).toBeNull();
    expect(readEnvironmentToken(session.replace(/^afkgw1\./, "afkenv1."), environmentKey(), now)).toBeNull();
  });

  it("is taken only where the environment names the hub's key and its own host", () => {
    const token = mintEnvironmentToken(HOST, now);
    const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: HOST };
    expect(driverOf(token, env, now)).toEqual({ host: HOST, proof: false, steps: false });
    expect(driverOf(token, { ...env, AFK_ENVIRONMENT_HOST: "demo-fixture.cell.afk.example.com" }, now)).toBeNull();
    expect(driverOf(token, { AFK_ENVIRONMENT_HOST: HOST }, now)).toBeNull();
    expect(takesDriver(env)).toBe(true);
    expect(takesDriver({})).toBe(false);
  });
});

describe("a Mac join code the hub mints for one environment (AFK-1683)", () => {
  const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: HOST };

  it("names one host and a new Mac, and is taken by that environment alone, for an hour", () => {
    const { code, macId } = mintEnvironmentJoinCode(HOST, now);
    expect(code.startsWith("afkenvmac1.integration-fixture.cell.afk.example.com.")).toBe(true);
    expect(readEnvironmentJoinCode(code, environmentKey(), now)).toMatchObject({ host: HOST, macId });
    expect(environmentJoinOf(code, env, now)).toEqual({ macId });
    expect(environmentJoinOf(code, { ...env, AFK_ENVIRONMENT_HOST: "do-afk-9-afk.cell.afk.example.com" }, now)).toMatchObject({ refused: expect.stringMatching(/not this environment/) });
    expect(environmentJoinOf(code, env, now + 61 * 60_000)).toMatchObject({ refused: expect.stringMatching(/expired/) });
  });

  it("is refused by a board that takes no driver, as every real board is", () => {
    const { code } = mintEnvironmentJoinCode(HOST, now);
    expect(environmentJoinOf(code, {}, now)).toMatchObject({ refused: expect.stringMatching(/takes no join code/) });
    expect(environmentJoinOf(code, { AFK_ENVIRONMENT_HOST: HOST }, now)).toMatchObject({ refused: expect.any(String) });
  });

  it("is never a driver token, nor a driver token a join code, though one key signs both", () => {
    const { code } = mintEnvironmentJoinCode(HOST, now);
    const token = mintEnvironmentToken(HOST, now);
    expect(driverOf(code, env, now)).toBeNull();
    expect(readEnvironmentToken(code.replace(/^afkenvmac1\./, "afkenv1."), environmentKey(), now)).toBeNull();
    expect(environmentJoinOf(token, env, now)).toBeNull();
    expect(environmentJoinOf(token.replace(/^afkenv1\./, "afkenvmac1."), env, now)).toMatchObject({ refused: expect.any(String) });
  });

  it("refuses a body that claims more than an hour, though the hub signed it, and a code it didn't sign", () => {
    const body = `afkenvmac1.${HOST}.0b0e8c55-1f2a-4c3d-9e8f-0a1b2c3d4e5f.${Math.floor(now / 1000) + 24 * 3600}`;
    expect(readEnvironmentJoinCode(`${body}.${signWithGatewayKey(body)}`, environmentKey(), now)).toBeNull();
    const { code } = mintEnvironmentJoinCode(HOST, now);
    expect(readEnvironmentJoinCode(code.replace(/[0-9a-f]$/, (c) => (c === "0" ? "1" : "0")), environmentKey(), now)).toBeNull();
  });
});

describe("a staging hub's driver (AFK-6584)", () => {
  const STG = "stg.afk.example.com";
  const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: STG, AFK_ENVIRONMENT_STAGING: "1" };

  it("takes its deliverer's token for its own host alone, as any environment does", () => {
    expect(isStagingHub(env)).toBe(true);
    expect(isStagingHub({ ...env, AFK_ENVIRONMENT_STAGING: undefined })).toBe(false);
    expect(driverOf(mintEnvironmentToken(STG, now), env, now)).toEqual({ host: STG, proof: false, steps: false });
    expect(driverOf(mintEnvironmentToken(HOST, now), env, now)).toBeNull();
  });

  it("takes no Mac join code from the hub that delivers it, and never makes its driver an Admin", () => {
    const { code } = mintEnvironmentJoinCode(STG, now);
    expect(environmentJoinOf(code, env, now)).toEqual({ refused: "a staging hub takes no join code from the hub that delivers it" });
    expect(driverIsCopyAdmin({ ...env, AFK_ENVIRONMENT_COPY: "1" })).toBe(false);
  });
});

describe("a proof's read-only driver (AFK-6794)", () => {
  const STG = "stg.afk.example.com";
  const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: STG, AFK_ENVIRONMENT_STAGING: "1" };

  it("says it is a proof's in the signed body, and is read back as one", () => {
    const token = mintEnvironmentToken(STG, now, 2 * 3600, PROOF_KIND);
    expect(token).toMatch(/^afkenv1\.stg\.afk\.example\.com\.\d+\.\d+\.proof\.[0-9a-f]+$/);
    expect(readEnvironmentToken(token, environmentKey(), now)).toMatchObject({ host: STG, proof: true });
    expect(driverOf(token, env, now)).toEqual({ host: STG, proof: true, steps: false });
    expect(driverOf(mintEnvironmentToken(HOST, now, 3600, PROOF_KIND), env, now)).toBeNull();
  });

  it("can't be made a replay's by taking its kind off, nor given another kind, since the signature covers it", () => {
    const token = mintEnvironmentToken(STG, now, 2 * 3600, PROOF_KIND);
    expect(readEnvironmentToken(token.replace(".proof.", "."), environmentKey(), now)).toBeNull();
    expect(readEnvironmentToken(token.replace(".proof.", ".steps."), environmentKey(), now)).toBeNull();
    const iat = Math.floor(now / 1000);
    const body = `afkenv1.${STG}.${iat}.${iat + 3600}.admin`;
    expect(readEnvironmentToken(`${body}.${signWithGatewayKey(body)}`, environmentKey(), now)).toBeNull();
  });

  it("is refused by a board that predates the kind, which reads no expiry where the kind sits", () => {
    const token = mintEnvironmentToken(STG, now, 2 * 3600, PROOF_KIND);
    // The reader's pattern before AFK-6794.
    expect(/^(afkenv1\.([a-z0-9.-]+)\.(\d+)\.(\d+))\.([0-9a-f]+)$/.test(token)).toBe(false);
  });
});

describe("a proof's steps driver (AFK-7224)", () => {
  const STG = "stg.afk.example.com";
  const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: STG, AFK_ENVIRONMENT_STAGING: "1" };

  it("says it is a proof's steps in the signed body, and is read back as steps, never as a read", () => {
    const token = mintEnvironmentToken(STG, now, 2 * 3600, STEPS_KIND);
    expect(token).toMatch(/^afkenv1\.stg\.afk\.example\.com\.\d+\.\d+\.steps\.[0-9a-f]+$/);
    expect(readEnvironmentToken(token, environmentKey(), now)).toMatchObject({ host: STG, proof: false, steps: true });
    expect(driverOf(token, env, now)).toEqual({ host: STG, proof: false, steps: true });
    expect(driverOf(mintEnvironmentToken(STG, now, 3600), env, now)).toEqual({ host: STG, proof: false, steps: false });
  });

  it("can't be made a replay's or a read's, since the signature covers its kind", () => {
    const token = mintEnvironmentToken(STG, now, 2 * 3600, STEPS_KIND);
    expect(readEnvironmentToken(token.replace(".steps.", "."), environmentKey(), now)).toBeNull();
    expect(readEnvironmentToken(token.replace(".steps.", ".proof."), environmentKey(), now)).toBeNull();
  });

  it("is refused by a board that predates the kind", () => {
    const token = mintEnvironmentToken(STG, now, 2 * 3600, STEPS_KIND);
    // The reader's pattern before AFK-7224, which took the proof kind alone.
    const m = /^(afkenv1\.([a-z0-9.-]+)\.(\d+)\.(\d+)(\.[a-z]+)?)\.([0-9a-f]+)$/.exec(token);
    expect(m?.[5]).toBe(".steps");
    expect(m?.[5] === `.${PROOF_KIND}`).toBe(false);
  });
});

/* AFK-10787: a replay copy's seal names one host and one digest, for two hours, and is never read as a driver token, nor one as it. */
describe("a replay copy's seal (AFK-10787)", () => {
  const digest = replayCopyDigest("A title", "A body", "1. It works.");

  it("names one host, what it seals and the copy's digest, read back only with this hub's key, for two hours", () => {
    const seal = mintReplayCopySeal(HOST, "todo", digest, now);
    expect(seal).toMatch(/^afkcopy1\./);
    expect(readReplayCopySeal(seal, environmentKey(), now)).toMatchObject({ host: HOST, what: "todo", sha256: digest });
    expect(readReplayCopySeal(seal.replace(digest, replayCopyDigest("A title", "Another body", "1. It works.")), environmentKey(), now)).toBeNull();
    expect(readReplayCopySeal(seal, environmentKey(), now + 2 * 3600_000 + 1000)).toBeNull();
    expect(readReplayCopySeal(seal, "not a key", now)).toBeNull();
  });

  it("names a standard's seal as one, and a seal whose kind was changed after signing reads as nobody's (AFK-11905)", () => {
    const sha = standardCopyDigest("## Code health");
    const seal = mintReplayCopySeal(HOST, "standard", sha, now);
    expect(readReplayCopySeal(seal, environmentKey(), now)).toMatchObject({ host: HOST, what: "standard", sha256: sha });
    expect(readReplayCopySeal(seal.replace(".standard.", ".todo."), environmentKey(), now)).toBeNull();
    expect(() => mintReplayCopySeal(HOST, "policy" as "todo", sha, now)).toThrow(/names what it seals/);
  });

  it("refuses a body that claims more than two hours, though the hub signed it", () => {
    const iat = Math.floor(now / 1000);
    const body = `afkcopy1.${HOST}.${iat}.${iat + 3 * 3600}.todo.${digest}`;
    expect(readReplayCopySeal(`${body}.${signWithGatewayKey(body)}`, environmentKey(), now)).toBeNull();
  });

  it("refuses a seal that names nothing it seals, as one minted before AFK-11905 did, though the hub signed it", () => {
    const iat = Math.floor(now / 1000);
    const body = `afkcopy1.${HOST}.${iat}.${iat + 3600}.${digest}`;
    expect(readReplayCopySeal(`${body}.${signWithGatewayKey(body)}`, environmentKey(), now)).toBeNull();
  });

  it("is never read as a driver token, nor a driver token as it, though one key signs both", () => {
    const seal = mintReplayCopySeal(HOST, "todo", digest, now);
    const steps = mintEnvironmentToken(HOST, now, 3600, STEPS_KIND, "AFK-1");
    expect(readEnvironmentToken(seal, environmentKey(), now)).toBeNull();
    expect(readEnvironmentToken(seal.replace(/^afkcopy1\./, "afkenv1."), environmentKey(), now)).toBeNull();
    expect(readReplayCopySeal(steps, environmentKey(), now)).toBeNull();
    expect(readReplayCopySeal(steps.replace(/^afkenv1\./, "afkcopy1."), environmentKey(), now)).toBeNull();
  });

  it("is the digest a copy hands back: its title, body and criteria each apart, so no text moves between them unseen", () => {
    expect(digest).toBe(createHash("sha256").update(JSON.stringify(["todo", "A title", "A body", "1. It works."])).digest("hex"));
    expect(replayCopyDigest("A title", "A body\n\n1. It works.", "")).not.toBe(digest);
    expect(standardCopyDigest("A body")).not.toBe(replayCopyDigest("", "A body", ""));
  });
});

/* AFK-13476: an egress entry's seal names its host, port and spec, and staging's board takes the steps' entry only under it. */
describe("an egress entry's seal (AFK-13476)", () => {
  const STG = "stg.afk.example.com";
  const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: STG, AFK_ENVIRONMENT_STAGING: "1" };
  const spec = { mode: "inspect" as const, rules: [{ methods: ["GET"], path: "/chrome-for-testing-public/" }] };
  const entry = { host: "storage.googleapis.com", port: 443, spec };
  const seal = mintReplayCopySeal(STG, "egress", egressEntryDigest(entry.host, entry.port, entry.spec), now);

  it("takes exactly the sealed entry for this board, and refuses one with no seal, another spec, port or host, or another kind's seal", () => {
    const todo = mintReplayCopySeal(STG, "todo", egressEntryDigest(entry.host, entry.port, entry.spec), now);
    const elsewhere = mintReplayCopySeal(HOST, "egress", egressEntryDigest(entry.host, entry.port, entry.spec), now);
    expect([
      unsealedEgressRefusal({ ...entry, seal }, env, now),
      unsealedEgressRefusal(entry, env, now),
      unsealedEgressRefusal({ ...entry, spec: { mode: "tunnel" }, seal }, env, now),
      unsealedEgressRefusal({ ...entry, port: 8443, seal }, env, now),
      unsealedEgressRefusal({ ...entry, host: "evil.example.com", seal }, env, now),
      unsealedEgressRefusal({ ...entry, seal: todo }, env, now),
      unsealedEgressRefusal({ ...entry, seal: elsewhere }, env, now),
      unsealedEgressRefusal({ ...entry, seal }, env, now + 2 * 3600_000 + 1000),
    ]).toEqual([
      null,
      expect.stringMatching(/no seal/),
      expect.stringMatching(/over other text than this/),
      expect.stringMatching(/over other text than this/),
      expect.stringMatching(/over other text than this/),
      expect.stringMatching(/a seal over a todo's copy, not this/),
      expect.stringMatching(/not this board/),
      expect.stringMatching(/expired/),
    ]);
  });
});
