import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idcStubFetch, IDC_STANDIN_PROFILE_ARN } from "./idc-stub";
import { kiroStubFetch } from "./kiro-stub";
import { log } from "./log";
import { readKiroModels, readKiroSeat, readKiroUsage } from "./kiro-management";
import { requestNote, withRequestNote } from "./request-note";
import { isAwsRegion } from "./aws-names";
import {
  dropSignIn,
  linkHost,
  KIRO_SIGN_IN_SCOPES,
  oidcUrl,
  registerClient,
  signInView,
  startSignIn,
  takeSignIn,
  trustedVerificationLink,
  type SignInView,
} from "./kiro-signin";

/**
 * A Kiro sign-in (AFK-8027) on the stand-ins for Identity Center
 * (`idc-stub.ts`) and Kiro's management API (`kiro-stub.ts`): the Security
 * lead's terms 4.2, 4.6 and 4.8, and AFK-8013's bound on its scopes.
 */

const person = { id: "person-admin", name: "Admin" };
const other = { id: "person-other", name: "Someone else" };
const now = () => Date.now();
const fast = { sleep: async () => {}, now };

/** Run a flow to its end, or to its profiles. */
async function settle(id: string, who = person): Promise<SignInView> {
  for (let i = 0; i < 200; i++) {
    const v = signInView(id, who.id)!;
    if (v.state === "profiles" || v.state === "ended") return v;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error("the flow never settled");
}

const start = (startUrl: string, deps = {}) => startSignIn({ person, idcRegion: "eu-west-2", startUrl }, { ...fast, ...deps });

describe("Identity Center's host and link (terms 4.6 and 4.8)", () => {
  it("builds the OIDC host from a Region in AWS's form alone, for its three calls alone", () => {
    expect(oidcUrl("eu-west-2", "token")).toBe("https://oidc.eu-west-2.amazonaws.com/token");
    expect(oidcUrl("us-gov-west-1", "client/register")).toBe("https://oidc.us-gov-west-1.amazonaws.com/client/register");
    for (const region of ["eu-west-2.evil.com", "evil.com/x", "EU-WEST-2", "eu-west-2#", "", "eu_west_2"]) {
      expect(isAwsRegion(region)).toBe(false);
      expect(() => oidcUrl(region, "token")).toThrow(/isn't an AWS Region's name/);
    }
    expect(() => oidcUrl("eu-west-2", "authorize" as never)).toThrow(/only client\/register, device_authorization, token/);
  });

  it("refuses a sign-in started with a Region or start URL from a request that isn't Identity Center's", () => {
    expect(() => startSignIn({ person, idcRegion: "attacker.example", startUrl: "https://fixture.awsapps.com/start" })).toThrow(/AWS's form/);
    expect(() => startSignIn({ person, idcRegion: "eu-west-2", startUrl: "https://fixture.example.com/start" })).toThrow(/awsapps\.com\/start/);
    // AWS's names have one decider, a click op's AWS sign-in's too (AFK-11874): no ISO Region, and no start URL label ending in a hyphen.
    expect(() => startSignIn({ person, idcRegion: "us-isob-east-1", startUrl: "https://fixture.awsapps.com/start" })).toThrow(/AWS's form/);
    expect(() => startSignIn({ person, idcRegion: "eu-west-2", startUrl: "https://fixture-.awsapps.com/start" })).toThrow(/awsapps\.com\/start/);
  });

  it("trusts a verification link only on *.awsapps.com or the Region's device.sso host", () => {
    expect(trustedVerificationLink("https://fixture.awsapps.com/start/#/device?user_code=ABCD-EFGH", "eu-west-2")).toBe(true);
    expect(trustedVerificationLink("https://device.sso.eu-west-2.amazonaws.com/?user_code=ABCD-EFGH", "eu-west-2")).toBe(true);
    for (const link of [
      "https://device.sso.us-east-1.amazonaws.com/",
      "http://fixture.awsapps.com/start",
      "https://awsapps.com.evil.example/start",
      "https://evil.example/fixture.awsapps.com",
      "https://user:pw@fixture.awsapps.com/start",
      "https://fixture.awsapps.com:8443/start",
      "not a link",
    ]) {
      expect(trustedVerificationLink(link, "eu-west-2")).toBe(false);
    }
  });

  it("trusts the sign-in Region's instance portal, on the IPv4 and dual-stack hosts (AFK-9068, trust AFK-9067)", () => {
    expect(trustedVerificationLink("https://ssoins-7223a1b2c3d4e5f6.eu-west-2.portal.amazonaws.com/#/device?user_code=ABCD-EFGH", "eu-west-2")).toBe(true);
    expect(trustedVerificationLink("https://ssoins-7223a1b2c3d4e5f6.portal.eu-west-2.app.aws/#/device?user_code=ABCD-EFGH", "eu-west-2")).toBe(true);
    expect(trustedVerificationLink("https://ssoins-7223a1b2c3d4e5f6.portal.us-gov-west-1.app.aws/#/device", "us-gov-west-1")).toBe(true);
  });

  it("refuses lookalikes of the instance portal", () => {
    for (const link of [
      // another Region
      "https://ssoins-7223a1b2.us-east-1.portal.amazonaws.com/#/device",
      "https://ssoins-7223a1b2.portal.us-east-1.app.aws/#/device",
      // an extra label, before or inside the id
      "https://ssoins-x.evil.portal.amazonaws.com/#/device",
      "https://ssoins-x.evil.eu-west-2.portal.amazonaws.com/#/device",
      "https://evil.ssoins-7223a1b2.eu-west-2.portal.amazonaws.com/#/device",
      "https://ssoins-7223a1b2.evil.portal.eu-west-2.app.aws/#/device",
      // an id that isn't one label of [a-z0-9]
      "https://ssoins-.eu-west-2.portal.amazonaws.com/#/device",
      "https://ssoins-72-23.eu-west-2.portal.amazonaws.com/#/device",
      "https://ssoins_7223.eu-west-2.portal.amazonaws.com/#/device",
      "https://ssoins-7223a1b2.portal.amazonaws.com/#/device",
      // a suffix after the host, or the right Region inside another host
      "https://ssoins-7223a1b2.eu-west-2.portal.amazonaws.com.evil.com/#/device",
      "https://ssoins-7223a1b2.portal.eu-west-2.app.aws.evil.com/#/device",
      "https://ssoins-7223a1b2.eu-west-2.portal.amazonaws.com.eu-west-2.evil.example/#/device",
      "https://evil.example/ssoins-7223a1b2.eu-west-2.portal.amazonaws.com",
      // http, a port, credentials
      "http://ssoins-7223a1b2.eu-west-2.portal.amazonaws.com/#/device",
      "https://ssoins-7223a1b2.eu-west-2.portal.amazonaws.com:8443/#/device",
      "https://user:pw@ssoins-7223a1b2.portal.eu-west-2.app.aws/#/device",
    ]) {
      expect(trustedVerificationLink(link, "eu-west-2"), link).toBe(false);
    }
    // A Region not in AWS's form never builds a host to compare with.
    expect(trustedVerificationLink("https://ssoins-7223a1b2.evil.example.portal.amazonaws.com/", "evil.example")).toBe(false);
  });

  it("trusts AWS's sign-in host for the sign-in Region, each matched whole (AFK-9510, trust AFK-9509)", () => {
    expect(trustedVerificationLink("https://eu-west-2.signin.aws/platform/authorize?request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3Afixture", "eu-west-2")).toBe(true);
    expect(trustedVerificationLink("https://eu-west-2.signin.aws.amazon.com/platform/authorize?request_uri=urn%3Afixture", "eu-west-2")).toBe(true);
    expect(trustedVerificationLink("https://us-gov-west-1.signin.aws/platform/authorize", "us-gov-west-1")).toBe(true);
  });

  it("refuses lookalikes of AWS's sign-in host", () => {
    for (const link of [
      // another Region
      "https://us-east-1.signin.aws/platform/authorize",
      "https://us-east-1.signin.aws.amazon.com/platform/authorize",
      // no Region, or a lookalike of the domain
      "https://signin.aws/platform/authorize",
      "https://signin.aws.amazon.com/platform/authorize",
      "https://evilsignin.aws/platform/authorize",
      "https://eu-west-2.evilsignin.aws/platform/authorize",
      // a suffix after the host
      "https://eu-west-2.signin.aws.evil.test/platform/authorize",
      "https://eu-west-2.signin.aws.amazon.com.evil.test/platform/authorize",
      "https://evil.test/eu-west-2.signin.aws/platform/authorize",
      // an extra label
      "https://evil.eu-west-2.signin.aws/platform/authorize",
      "https://eu-west-2.evil.signin.aws/platform/authorize",
      "https://evil.eu-west-2.signin.aws.amazon.com/platform/authorize",
      // http, a port, credentials
      "http://eu-west-2.signin.aws/platform/authorize",
      "https://eu-west-2.signin.aws:8443/platform/authorize",
      "https://user:pw@eu-west-2.signin.aws/platform/authorize",
      "https://user@eu-west-2.signin.aws.amazon.com/platform/authorize",
    ]) {
      expect(trustedVerificationLink(link, "eu-west-2"), link).toBe(false);
    }
    // A Region not in AWS's form never builds a host to compare with.
    expect(trustedVerificationLink("https://evil.example.signin.aws/platform/authorize", "evil.example")).toBe(false);
  });

  it("reads a link's host alone, for the log line a shown or refused link writes", () => {
    expect(linkHost("https://sign-in.example.com/start/#/device?user_code=ABCD-EFGH")).toBe("sign-in.example.com");
    expect(linkHost("not a link")).toBeNull();
  });
});

describe("the client registration (AFK-8013's bound)", () => {
  it("asks Kiro's own scopes alone, never sso:account:access", async () => {
    expect([...KIRO_SIGN_IN_SCOPES]).toEqual(["codewhisperer:completions", "codewhisperer:analysis", "codewhisperer:conversations"]);
    const was = process.env.VITEST;
    const asked: Record<string, unknown>[] = [];
    process.env.VITEST = "";
    try {
      await registerClient("eu-west-2", (async (url: string, init: RequestInit) => {
        asked.push(JSON.parse(init.body as string));
        return idcStubFetch(url, init);
      }) as typeof fetch);
    } finally {
      process.env.VITEST = was;
    }
    expect(asked).toEqual([{ clientName: "afk", clientType: "public", scopes: ["codewhisperer:completions", "codewhisperer:analysis", "codewhisperer:conversations"] }]);
    expect(JSON.stringify(asked)).not.toContain("sso:account:access");
  });
});

describe("a sign-in's flow, on the stand-ins", () => {
  let ids: string[] = [];
  beforeEach(() => {
    ids = [];
  });
  afterEach(() => ids.forEach(dropSignIn));

  it("runs Starting, Code and Profiles, calling Identity Center's three endpoints alone, and shows only the code and link", async () => {
    const was = process.env.VITEST;
    const called: string[] = [];
    process.env.VITEST = "";
    let v: SignInView;
    try {
      const recorded = (async (url: string, init: RequestInit) => {
        called.push(new URL(url).host + new URL(url).pathname);
        return (url.includes(".kiro.dev") ? kiroStubFetch : idcStubFetch)(url, init);
      }) as typeof fetch;
      const first = start("https://fixture.awsapps.com/start", { fetch: recorded });
      ids.push(first.id);
      expect(first).toEqual({ id: first.id, state: "starting" });
      v = await settle(first.id);
    } finally {
      process.env.VITEST = was;
    }
    expect(v).toEqual({ id: v.id, state: "profiles", profiles: [{ arn: IDC_STANDIN_PROFILE_ARN, name: "Stand-in seat", region: "eu-central-1" }] });
    const oidc = called.filter((c) => c.startsWith("oidc."));
    expect(new Set(oidc)).toEqual(new Set(["oidc.eu-west-2.amazonaws.com/client/register", "oidc.eu-west-2.amazonaws.com/device_authorization", "oidc.eu-west-2.amazonaws.com/token"]));
    expect(called.filter((c) => !c.startsWith("oidc."))).toEqual(["management.us-east-1.kiro.dev/", "management.eu-central-1.kiro.dev/"]);
  });

  it("runs outside the stores of the request that started it (Verification standard 2.44)", async () => {
    const notes: unknown[] = [];
    const watched = (async (url: string, init: RequestInit) => {
      notes.push(requestNote());
      return (url.includes(".kiro.dev") ? kiroStubFetch : idcStubFetch)(url, init);
    }) as typeof fetch;
    const was = process.env.VITEST;
    process.env.VITEST = "";
    try {
      const first = withRequestNote({ id: "door-0123456789", statements: 0, bytes: null }, () => start("https://fixture.awsapps.com/start", { fetch: watched }));
      ids.push(first.id);
      expect((await settle(first.id)).state).toBe("profiles");
    } finally {
      process.env.VITEST = was;
    }
    expect(notes.length).toBeGreaterThan(3);
    expect(notes.every((n) => n === undefined)).toBe(true);
  });

  it("shows the code and Identity Center's link while it waits, and never the device code", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const v = start("https://fixture.awsapps.com/start", { sleep: () => gate });
    ids.push(v.id);
    let code: SignInView | null = null;
    for (let i = 0; i < 100 && code?.state !== "code"; i++) {
      await new Promise((r) => setTimeout(r, 2));
      code = signInView(v.id, person.id);
    }
    expect(code).toMatchObject({ state: "code", link: expect.stringMatching(/^https:\/\/fixture\.awsapps\.com\/start\/#\/device\?user_code=/), userCode: expect.stringMatching(/^[A-Z]{4}-[A-Z]{4}$/) });
    expect(Object.keys(code!).sort()).toEqual(["expiresAt", "id", "link", "state", "userCode"]);
    // Read back only by the person who started it.
    expect(signInView(v.id, other.id)).toBeNull();
    release();
  });

  it.each([
    ["denied", "denied"],
    ["expired", "expired"],
    ["noprofile", "noProfile"],
    ["deviceoff", "deviceOff"],
  ] as const)("ends %s in its own words", async (label, ending) => {
    const v = start(`https://${label}.awsapps.com/start`);
    ids.push(v.id);
    expect(await settle(v.id)).toEqual({ id: v.id, state: "ended", ending });
  });

  it("refuses a link afk doesn't trust, and shows none", async () => {
    const v = start("https://untrusted.awsapps.com/start");
    ids.push(v.id);
    const ended = await settle(v.id);
    expect(ended).toEqual({ id: v.id, state: "ended", ending: "untrusted" });
    expect(JSON.stringify(ended)).not.toContain("example.com");
  });

  it("logs a refused link by its host alone, never the link or the user code, and logs no link as shown", async () => {
    const warn = vi.spyOn(log, "warn");
    const info = vi.spyOn(log, "info");
    try {
      const v = start("https://untrusted.awsapps.com/start");
      ids.push(v.id);
      await settle(v.id);
      const lines = warn.mock.calls.filter(([module]) => module === "kiro-signin");
      expect(lines).toEqual([["kiro-signin", "a sign-in stopped: Identity Center answered a link on a host afk doesn't trust", { host: "sign-in.example.com" }]]);
      expect(JSON.stringify(lines)).not.toMatch(/user_code|https:|#\/device/);
      expect(info.mock.calls.filter(([module]) => module === "kiro-signin")).toEqual([]);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("shows AWS's regional sign-in link, and logs it by its host alone (AFK-9510)", async () => {
    const info = vi.spyOn(log, "info");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    try {
      const v = start("https://regional.awsapps.com/start", { sleep: () => gate });
      ids.push(v.id);
      let code: SignInView | null = null;
      for (let i = 0; i < 100 && code?.state !== "code"; i++) {
        await new Promise((r) => setTimeout(r, 2));
        code = signInView(v.id, person.id);
      }
      expect(code).toMatchObject({ state: "code", link: expect.stringMatching(/^https:\/\/eu-west-2\.signin\.aws\/platform\/authorize\?request_uri=/) });
      const lines = info.mock.calls.filter(([module]) => module === "kiro-signin");
      expect(lines).toEqual([["kiro-signin", "a sign-in shows Identity Center's link", { host: "eu-west-2.signin.aws" }]]);
      expect(JSON.stringify(lines)).not.toMatch(/request_uri|platform|authorize|https:/);
      expect(JSON.stringify(lines)).not.toContain((code as { userCode: string }).userCode);
    } finally {
      info.mockRestore();
      release();
    }
  });

  it("checks again at the finish that the person is still the holder, and keeps nothing where they aren't", async () => {
    const v = start("https://fixture.awsapps.com/start");
    ids.push(v.id);
    await settle(v.id);
    expect(takeSignIn(v.id, other, IDC_STANDIN_PROFILE_ARN, true)).toBeNull();
    expect(takeSignIn(v.id, person, "arn:aws:codewhisperer:eu-central-1:000000000000:profile/NOT-LISTED", true)).toBeNull();
    expect(takeSignIn(v.id, person, IDC_STANDIN_PROFILE_ARN, false)).toEqual({ ending: "notHolder" });
    expect(signInView(v.id, person.id)).toEqual({ id: v.id, state: "ended", ending: "notHolder" });
    expect(takeSignIn(v.id, person, IDC_STANDIN_PROFILE_ARN, true)).toBeNull();
  });

  it("leaves its holder's sign-in flat beside its mark, and forgets the flow once taken", async () => {
    const at = Date.parse("2026-11-18T01:00:00Z");
    const v = start("https://fixture.awsapps.com/start");
    await settle(v.id);
    const taken = takeSignIn(v.id, person, IDC_STANDIN_PROFILE_ARN, true, at);
    if (!taken || "ending" in taken) throw new Error("not taken");
    expect(Object.keys(taken.secret).sort()).toEqual(["clientId", "clientSecret", "clientSecretExpiresAt", "idcRegion", "profileArn", "refreshToken", "signIn", "startUrl"]);
    expect(taken.secret).toMatchObject({ signIn: "true", idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start", profileArn: IDC_STANDIN_PROFILE_ARN });
    expect(taken.mark).toEqual({ startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: person.id, at: new Date(at).toISOString() });
    expect(taken.region).toBe("eu-central-1");
    expect(taken.accessToken).toMatch(/^aoaStandinX/);
    // 90 days on, the client's own expiry being about as far.
    expect(Date.parse(taken.lapsesAt)).toBeLessThanOrEqual(at + 90 * 86_400_000);
    expect(signInView(v.id, person.id)).toBeNull();
  });
});

describe("Check, models and credits on a sign-in (AFK-8027)", () => {
  it("send no tokentype and put the profile in each body, which Kiro's stand-in holds them to", async () => {
    const v = start("https://fixture.awsapps.com/start");
    await settle(v.id);
    const taken = takeSignIn(v.id, person, IDC_STANDIN_PROFILE_ARN, true);
    if (!taken || "ending" in taken) throw new Error("not taken");
    const cred = { accessToken: taken.accessToken, profileArn: IDC_STANDIN_PROFILE_ARN };
    const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
    const spy = (async (url: string, init: RequestInit) => {
      sent.push({ headers: new Headers(init.headers), body: JSON.parse(init.body as string) });
      return kiroStubFetch(url, init);
    }) as typeof fetch;
    const was = process.env.VITEST;
    process.env.VITEST = "";
    try {
      const seat = await readKiroSeat(cred, "eu-central-1", spy);
      expect(seat.claude.map((m) => m.id)).toContain("claude-opus-5.5");
      expect(seat.usage).toMatchObject({ used: 22, limit: 500 });
      expect((await readKiroModels(cred, "eu-central-1", spy)).length).toBeGreaterThan(0);
      expect((await readKiroUsage(cred, "eu-central-1", spy)).limit).toBe(500);
    } finally {
      process.env.VITEST = was;
    }
    for (const s of sent) {
      expect(s.headers.get("tokentype")).toBeNull();
      expect(s.headers.get("authorization")).toBe(`Bearer ${taken.accessToken}`);
      expect(s.body.profileArn).toBe(IDC_STANDIN_PROFILE_ARN);
    }
    // A key's GetProfile isn't a sign-in's call.
    expect(sent.map((s) => s.headers.get("x-amz-target"))).not.toContain("AmazonCodeWhispererService.GetProfile");
    // Kiro refuses a sign-in sent as a key, or without its profile.
    const asKey = await kiroStubFetch("https://management.eu-central-1.kiro.dev/", {
      method: "POST",
      headers: { authorization: `Bearer ${taken.accessToken}`, tokentype: "API_KEY", "x-amz-target": "KiroControlPlaneBearerService.ListAvailableModels" },
      body: JSON.stringify({ origin: "KIRO_CLI", profileArn: IDC_STANDIN_PROFILE_ARN }),
    });
    expect(await asKey.json()).toMatchObject({ message: "Invalid token" });
    const noProfile = await kiroStubFetch("https://management.eu-central-1.kiro.dev/", {
      method: "POST",
      headers: { authorization: `Bearer ${taken.accessToken}`, "x-amz-target": "KiroControlPlaneBearerService.ListAvailableModels" },
      body: JSON.stringify({ origin: "KIRO_CLI" }),
    });
    expect(await noProfile.json()).toMatchObject({ message: "Invalid profileArn." });
  });
});
