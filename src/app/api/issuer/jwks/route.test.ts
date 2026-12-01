import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mintAccountToken } from "@/lib/account-issuer";
import { GET as discovery } from "../openid-configuration/route";
import { GET as jwks } from "./route";

/**
 * afk's own issuer, served live (AFK-2146): the discovery document and the
 * JWKS a hub's door rewrites `/.well-known/openid-configuration` and `/jwks`
 * to, so AWS's IAM OIDC provider for `https://<issuer host>` reads them at
 * exactly those paths. Both 404 where the instance issues nothing.
 */
const saved = { home: process.env.AFK_HOME, issuer: process.env.AFK_ISSUER };
beforeAll(() => {
  process.env.AFK_HOME = mkdtempSync(path.join(tmpdir(), "afk-issuer-route-"));
});
afterAll(() => {
  for (const [k, v] of [["AFK_HOME", saved.home], ["AFK_ISSUER", saved.issuer]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("GET /api/issuer/openid-configuration and /api/issuer/jwks", () => {
  it("answers 404 where AFK_ISSUER is unset", async () => {
    delete process.env.AFK_ISSUER;
    expect((await discovery()).status).toBe(404);
    expect((await jwks()).status).toBe(404);
  });

  it("names the issuer and its /jwks, whose key verifies a token it mints", async () => {
    process.env.AFK_ISSUER = "https://issuer.afk.example.com";
    const doc = (await (await discovery()).json()) as Record<string, unknown>;
    expect(doc).toMatchObject({ issuer: "https://issuer.afk.example.com", jwks_uri: "https://issuer.afk.example.com/jwks" });
    const res = await jwks();
    expect(res.status).toBe(200);
    const { keys } = (await res.json()) as { keys: { kid: string; kty: string; n: string; e: string }[] };
    expect(keys).toHaveLength(1);
    expect(JSON.stringify(keys)).not.toMatch(/"d"/);
    const { token } = mintAccountToken("0b7e3c1a-1111-4222-8333-444444444444", "sts.amazonaws.com");
    const [h, p, sig] = token.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString()).kid).toBe(keys[0].kid);
    const key = createPublicKey({ key: { kty: keys[0].kty, n: keys[0].n, e: keys[0].e }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${h}.${p}`), key, Buffer.from(sig, "base64url"))).toBe(true);
  });
});
