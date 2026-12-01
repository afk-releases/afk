import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import type { AppStoreTargetSpec, DeliveryTarget } from "../domain/releases";
import { appStoreTarget, nextBuildNumber, setAppStoreForTests } from "./app-store";
import { ascToken, compareBuildNumbers, onSaleBuild } from "./app-store-api";
import { changeText } from "./change-set";
import { writeDeliverySecret } from "./secrets";
import { describeTarget, targetProblem, targetSpecSchema } from "./targets";

/** TestFlight as a delivery (AFK-645): what App Store Connect is read for, and how the change set says it. */

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const p8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

afterEach(() => setAppStoreForTests(null));

async function spec(over: Partial<AppStoreTargetSpec> = {}): Promise<AppStoreTargetSpec> {
  const client = `client-${randomUUID().slice(0, 8)}`;
  const apiKey = await writeDeliverySecret(client, "asc-key", { keyId: "ABC123DEF4", issuerId: "69a6de7f-0000-47e3-e053-5b8c7c11a4d1", p8 });
  return targetSpecSchema.parse({
    kind: "app-store",
    bundleId: "com.example.till",
    repo: "till",
    project: "shell/ios/Shop.xcodeproj",
    workspace: null,
    scheme: "Shop",
    identity: `/nowhere/${client}/till-distribution.json`,
    apiKey,
    upload: false,
    ...over,
  }) as AppStoreTargetSpec;
}

const product = { id: "p", name: "Till", slug: "till", repos: [{ name: "till" }] } as unknown as Product;

describe("App Store Connect's token", () => {
  it("is ES256 with the key's id, for the issuer and App Store Connect's audience, twenty minutes long", () => {
    const token = ascToken({ keyId: "ABC123DEF4", issuerId: "issuer", p8 }, Date.parse("2026-10-13T12:00:00Z"));
    const [h, p, s] = token.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "ABC123DEF4", typ: "JWT" });
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(payload).toMatchObject({ iss: "issuer", aud: "appstoreconnect-v1" });
    expect(payload.exp - payload.iat).toBe(1200);
    expect(verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
  });
});

describe("build numbers", () => {
  it("count on from the highest, part by part as numbers", () => {
    expect(nextBuildNumber(null)).toBe("1");
    expect(nextBuildNumber("198")).toBe("199");
    expect(nextBuildNumber("1.2.9")).toBe("1.2.10");
    expect(compareBuildNumbers("198", "99")).toBeGreaterThan(0);
    expect(() => nextBuildNumber("abc")).toThrow(/not one afk can count on from/);
  });
});

describe("an app-store target", () => {
  it("is declared with a project or a workspace, and says on the card what it signs with and whether it uploads", async () => {
    const s = await spec();
    expect(targetProblem(product, "testflight", s)).toBeNull();
    expect(targetProblem(product, "testflight", { ...s, workspace: "x.xcworkspace" })).toMatch(/project or its workspace/);
    const lines = describeTarget("testflight", s);
    expect(lines[0]).toBe("testflight: TestFlight for com.example.till in App Store Connect (https://api.appstoreconnect.apple.com)");
    expect(lines.join("\n")).toMatch(/validates, and uploads nothing, with/);
    expect(lines.join("\n")).toMatch(/fetched for that job alone and deleted after/);
  });

  it("evaluates to the newest build going to the next number, of the version's commit", async () => {
    const asked: string[] = [];
    setAppStoreForTests(async (url) => {
      const u = String(url);
      asked.push(u);
      if (u.includes("/v1/apps?")) return new Response(JSON.stringify({ data: [{ id: "6700000001" }] }));
      if (u.includes("/v1/builds?"))
        return new Response(JSON.stringify({ data: [{ id: "b1", attributes: { version: "99" } }, { id: "b2", attributes: { version: "198" } }, { id: "b3", attributes: { version: "150" } }] }));
      return new Response("{}", { status: 404 });
    });
    const s = await spec();
    const target = { id: "t", productId: "p", name: "testflight", spec: s, createdAt: "", updatedAt: "" } as DeliveryTarget;
    const version = "8fc49ad0000000000000000000000000000000aa";
    const evaluation = await appStoreTarget.evaluate({ product, target, version, prior: null, work: "/tmp", log: () => {} });
    expect(evaluation.pins).toEqual({ app: "6700000001", buildNumber: "199" });
    expect(changeText(evaluation.items).split("\n")[0]).toBe("[testflight] com.example.till in App Store Connect: build 198 → build 199 of 8fc49ad (validated only, not uploaded)");
    expect(asked[0]).toContain("filter[bundleId]=com.example.till");
  });

  it("says what App Store Connect refused", async () => {
    setAppStoreForTests(async () => new Response(JSON.stringify({ errors: [{ title: "Forbidden", detail: "The API key in use does not allow this request" }] }), { status: 403 }));
    const s = await spec();
    const target = { id: "t", productId: "p", name: "testflight", spec: s, createdAt: "", updatedAt: "" } as DeliveryTarget;
    await expect(appStoreTarget.evaluate({ product, target, version: "a".repeat(40), prior: null, work: "/tmp", log: () => {} })).rejects.toThrow(
      /answered 403 to \/v1\/apps: Forbidden: The API key in use does not allow this request/,
    );
  });
  it("reads the build on sale on the App Store, signed with the target's key, or none (AFK-1142)", async () => {
    const asked: { url: string; auth: string | null }[] = [];
    let onSale = true;
    setAppStoreForTests(async (url, init) => {
      const u = String(url);
      asked.push({ url: u, auth: new Headers(init?.headers).get("authorization") });
      if (u.includes("/v1/apps?")) return new Response(JSON.stringify({ data: [{ id: "6700000001" }] }));
      if (u.includes("/v1/apps/6700000001/appStoreVersions?"))
        return new Response(
          JSON.stringify(
            onSale
              ? { data: [{ id: "v1", attributes: { versionString: "1.4" }, relationships: { build: { data: { type: "builds", id: "b9" } } } }], included: [{ type: "builds", id: "b9", attributes: { version: "131" } }] }
              : { data: [] },
          ),
        );
      return new Response("{}", { status: 404 });
    });
    const s = await spec();
    expect(await onSaleBuild(s)).toBe("131");
    expect(asked[1].url).toContain("filter[appStoreState]=READY_FOR_SALE&include=build");
    expect(asked[1].auth).toMatch(/^Bearer /);
    onSale = false;
    expect(await onSaleBuild(s)).toBeNull();
  });
});
