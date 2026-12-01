import { createPrivateKey, sign } from "node:crypto";
import type { AppStoreTargetSpec } from "../domain/releases";
import { readAscKey } from "./asc-key";
import { ascStubFetch } from "./asc-stub";
import { readDeliverySecret } from "./secrets";

/**
 * App Store Connect's API, as the TestFlight target and the chain's floor
 * gate read it (AFK-645, AFK-1142): its token, its answers, the app's builds
 * and the build on sale. Apart from `app-store.ts`, which archives on the
 * Mac service, so the chain reads the store without loading the Mac
 * service's coordinator (AFK-8853).
 */

type Fetch = typeof fetch;
let fetchImpl: Fetch = (...a) => fetch(...a);

/** The suite's App Store Connect, which `setAppStoreForTests` sets. */
export function setAscFetchForTests(f: Fetch | null): void {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** App Store Connect's token: ES256, signed with the team key, for twenty minutes. */
export function ascToken(key: { keyId: string; issuerId: string; p8: string }, now = Date.now()): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: key.keyId, typ: "JWT" }));
  const iat = Math.floor(now / 1000);
  const payload = b64url(JSON.stringify({ iss: key.issuerId, iat, exp: iat + 20 * 60, aud: "appstoreconnect-v1" }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key: createPrivateKey(key.p8), dsaEncoding: "ieee-p1363" });
  return `${header}.${payload}.${b64url(signature)}`;
}

export type Api = <T>(path: string) => Promise<T>;

export async function api(spec: AppStoreTargetSpec): Promise<Api> {
  // `stub://asc` is the tier's App Store Connect (asc-stub.ts), which holds no key.
  const stubbed = spec.api.startsWith("stub://");
  if (stubbed && process.env.AFK_TIER !== "1" && !process.env.VITEST) throw new Error(`${spec.api} is the integration tier's stand-in for App Store Connect, and this afk is not the tier`);
  const key = stubbed ? null : readAscKey(await readDeliverySecret(spec.apiKey), spec.apiKey);
  const doFetch: Fetch = stubbed ? ascStubFetch : fetchImpl;
  return async <T>(path: string) => {
    const res = await doFetch(`${spec.api.replace(/\/+$/, "")}${path}`, {
      headers: { ...(key ? { authorization: `Bearer ${ascToken(key)}` } : {}), accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let said = text.slice(0, 500);
      try {
        const errors = (JSON.parse(text) as { errors?: { title?: string; detail?: string }[] }).errors ?? [];
        if (errors.length) said = errors.map((e) => [e.title, e.detail].filter(Boolean).join(": ")).join("; ");
      } catch {}
      throw new Error(`App Store Connect answered ${res.status} to ${path.split("?")[0]}: ${said}`);
    }
    return JSON.parse(text) as T;
  };
}

export interface Build {
  id: string;
  attributes: { version: string; processingState?: string; uploadedDate?: string };
}

export async function appId(a: Api, spec: AppStoreTargetSpec): Promise<string> {
  const res = await a<{ data: { id: string }[] }>(`/v1/apps?filter[bundleId]=${encodeURIComponent(spec.bundleId)}&limit=2`);
  if (res.data.length !== 1) throw new Error(`App Store Connect has ${res.data.length === 0 ? "no app" : "more than one app"} for ${spec.bundleId}, as this key sees it`);
  return res.data[0].id;
}

/** Build numbers compared part by part, as numbers: "198" is after "99". */
export function compareBuildNumbers(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The app's highest build number among its recent uploads: what the next
 * must go above, since App Store Connect refuses a build number it has seen.
 */
export async function newestBuild(a: Api, app: string): Promise<Build | null> {
  const res = await a<{ data: Build[] }>(`/v1/builds?filter[app]=${app}&sort=-uploadedDate&limit=50&fields[builds]=version,processingState,uploadedDate`);
  return res.data.reduce<Build | null>((best, b) => (!best || compareBuildNumbers(b.attributes.version, best.attributes.version) > 0 ? b : best), null);
}

/**
 * The build number of the app's version on sale on the App Store, or null
 * where none is (AFK-1142): what a store install gets, so what a chain's
 * `floor` gate holds a backend's oldest accepted build against. TestFlight's
 * builds don't count, since no store install can have one.
 */
export async function onSaleBuild(spec: AppStoreTargetSpec): Promise<string | null> {
  const a = await api(spec);
  const app = await appId(a, spec);
  const res = await a<{ data: { attributes?: { versionString?: string }; relationships?: { build?: { data?: { id: string } | null } } }[]; included?: Build[] }>(
    `/v1/apps/${app}/appStoreVersions?filter[appStoreState]=READY_FOR_SALE&include=build&fields[builds]=version&limit=1`,
  );
  const live = res.data[0];
  if (!live) return null;
  const id = live.relationships?.build?.data?.id;
  const build = (res.included ?? []).find((b) => b.id === id);
  if (!build) throw new Error(`version ${live.attributes?.versionString ?? "?"} of ${spec.bundleId} is on sale but App Store Connect names no build for it`);
  return build.attributes.version;
}
