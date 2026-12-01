import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAccount, listAccounts } from "@/lib/store/bound/accounts";
import { signInPerson } from "@/lib/store/bound/people";
import { grantRole } from "@/lib/store/bound/roles";
import { createProduct } from "@/lib/store/bound/products";
import { listExpiries } from "@/lib/store/bound/expiries";
import { readAccountSecret } from "@/lib/account-token";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { IDC_STANDIN_PROFILE_ARN } from "@/lib/idc-stub";
import { heldAccessToken } from "@/lib/kiro-signin";
import type { SignInView } from "@/lib/kiro-signin-words";

const { POST: START } = await import("./route");
const { GET, POST: FINISH } = await import("./[id]/route");
const { PUT: HOLDER } = await import("../[id]/holder/route");
const { PATCH } = await import("../[id]/route");

/*
 * Add account › Kiro › Sign in, and a holder change on the account it adds
 * (AFK-8027), on the stand-ins for Identity Center and Kiro: whoever signs
 * in holds it (the plan's decision 6); the finish checks again that they
 * still may (term 4.6); and a holder change deletes the sign-in at once
 * (term 4.7), to someone who can sign in there alone.
 */

const ALL_ADMIN = JSON.stringify({ all: "admin", clients: {}, products: {} });
const MEMBER = JSON.stringify({ all: "member", clients: {}, products: {} });
const as = (personId: string, sight = ALL_ADMIN) => ({ [PERSON_HEADER]: `person:${personId}`, [SIGHT_HEADER]: sight });
const req = (url: string, method: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`http://x${url}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function view(id: string, personId: string): Promise<SignInView> {
  for (let i = 0; i < 400; i++) {
    const res = await GET(req(`/api/accounts/sign-in/${id}`, "GET", as(personId)), params(id));
    const v = ((await res.json()) as { signIn: SignInView }).signIn;
    if (v.state === "profiles" || v.state === "ended") return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("the flow never settled");
}

let hubWas: string | undefined;
let platformWas: string | undefined;
beforeEach(() => {
  hubWas = process.env.AFK_HUB;
  platformWas = process.env.AFK_HISTORY_PLATFORM;
  process.env.AFK_HUB = "1";
});
afterEach(() => {
  if (hubWas === undefined) delete process.env.AFK_HUB;
  else process.env.AFK_HUB = hubWas;
  if (platformWas === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformWas;
});

describe("Add account › Kiro › Sign in (AFK-8027)", () => {
  it("adds the account held by whoever signed in, with their sign-in in its secret, and files its Expiry register entry", async () => {
    const tag = Math.random().toString(36).slice(2, 8);
    // afk's own product, whose register the entry goes on, as a tier names its stand-in.
    const afk = await createProduct(`Platform ${tag}`);
    process.env.AFK_HISTORY_PLATFORM = afk.slug ?? undefined;
    const admin = await signInPerson({ issuer: "https://idp.test", subject: `admin-${tag}`, name: `Admin ${tag}` });
    const started = await START(req("/api/accounts/sign-in", "POST", as(admin.id), { idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start" }));
    expect(started.status).toBe(202);
    const { signIn } = (await started.json()) as { signIn: SignInView };
    expect(signIn.state).toBe("starting");
    const at = await view(signIn.id, admin.id);
    expect(at).toMatchObject({ state: "profiles" });
    // Another person reads nothing of it, and can't finish it.
    expect((await GET(req(`/x`, "GET", as("someone-else")), params(signIn.id))).status).toBe(404);

    const name = `Kiro sign-in ${tag}`;
    const res = await FINISH(
      req(`/api/accounts/sign-in/${signIn.id}`, "POST", as(admin.id), { profileArn: IDC_STANDIN_PROFILE_ARN, name, providerSettings: { creditPrice: "0.05" }, modelMap: { opus: "claude-opus-5.5" } }),
      params(signIn.id),
    );
    expect(res.status).toBe(201);
    const text = await res.text();
    const row = (await listAccounts()).find((a) => a.name === name)!;
    expect(row.holder).toEqual({ id: admin.id, name: admin.name });
    expect(row.providerSettings).toMatchObject({ region: "eu-central-1", creditPrice: 0.05, signIn: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: admin.id } });
    const secret = readAccountSecret((await getAccount(row.id))!);
    expect(secret).toMatchObject({ signIn: "true", idcRegion: "eu-west-2", profileArn: IDC_STANDIN_PROFILE_ARN });
    for (const k of ["clientId", "clientSecret", "refreshToken"]) {
      expect(secret[k]).toBeTruthy();
      expect(text).not.toContain(secret[k]);
    }
    expect(heldAccessToken(row.id)).toMatch(/^aoaStandinX/);
    expect(text).not.toContain(heldAccessToken(row.id)!);
    {
      const entry = (await listExpiries(afk.id)).find((e) => e.whatLapses === `${name}'s sign-in, held by ${admin.name}`);
      expect(entry).toMatchObject({ service: "Kiro" });
      expect(Date.parse(entry!.expiresAt!)).toBeGreaterThan(Date.now() + 80 * 86_400_000);
    }

    // A key is never pasted over a sign-in.
    const pasted = await PATCH(req(`/api/accounts/${row.id}`, "PATCH", as(admin.id), { apiKey: "ksk_standin_fixture_key" }), params(row.id));
    expect(pasted.status).toBe(400);

    // A rename writes the entry again under the new name, and the holder change below still finds it.
    const renamed = `${name} renamed`;
    expect((await PATCH(req(`/api/accounts/${row.id}`, "PATCH", as(admin.id), { name: renamed }), params(row.id))).status).toBe(200);
    {
      const entries = (await listExpiries(afk.id)).filter((e) => e.service === "Kiro" && e.whatLapses.includes(tag));
      expect(entries.map((e) => e.whatLapses)).toEqual([`${renamed}'s sign-in, held by ${admin.name}`]);
      expect((await getAccount(row.id))!.providerSettings.signIn?.expiry).toBe(entries[0].id);
    }

    // A holder change: refused to someone who can't sign in there, and to anyone else it deletes the sign-in at once.
    const member = await signInPerson({ issuer: "https://idp.test", subject: `member-${tag}`, name: `Member ${tag}` });
    const refused = await HOLDER(req(`/api/accounts/${row.id}/holder`, "PUT", as(admin.id), { personId: member.id }), params(row.id));
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(`${member.name} can't sign in to ${renamed}: only an Admin at All clients can hold a sign-in account.`);
    expect(readAccountSecret((await getAccount(row.id))!).refreshToken).toBeTruthy();
    const next = await signInPerson({ issuer: "https://idp.test", subject: `next-${tag}`, name: `Next ${tag}` });
    await grantRole({ personId: next.id, scope: { kind: "all" }, role: "admin", by: null });
    const moved = await HOLDER(req(`/api/accounts/${row.id}/holder`, "PUT", as(admin.id), { personId: next.id }), params(row.id));
    expect(moved.status).toBe(200);
    const after = (await getAccount(row.id))!;
    expect(after.holder).toEqual({ id: next.id, name: next.name });
    expect(after.providerSettings.signIn).toMatchObject({ by: null, at: null });
    expect(heldAccessToken(row.id)).toBeNull();
    // Its refresh token and client secret are gone, so nothing can be read as a sign-in until the new holder signs in.
    expect(() => readAccountSecret(after)).toThrow(/sign-in .*Sign in again in Settings/);
    expect((await listExpiries(afk.id)).some((e) => e.service === "Kiro" && e.whatLapses.includes(tag))).toBe(false);

    // Only the holder signs in again: the old holder is refused, the new one starts it.
    expect((await START(req("/api/accounts/sign-in", "POST", as(admin.id), { accountId: row.id }))).status).toBe(403);
    const again = await START(req("/api/accounts/sign-in", "POST", as(next.id, MEMBER), { accountId: row.id }));
    expect(again.status).toBe(202);
    const flow = ((await again.json()) as { signIn: SignInView }).signIn;
    await view(flow.id, next.id);
    const kept = await FINISH(req(`/api/accounts/sign-in/${flow.id}`, "POST", as(next.id, MEMBER), { profileArn: IDC_STANDIN_PROFILE_ARN }), params(flow.id));
    expect(kept.status).toBe(200);
    expect((await getAccount(row.id))!.providerSettings.signIn).toMatchObject({ by: next.id });
    expect(readAccountSecret((await getAccount(row.id))!).refreshToken).toBeTruthy();
    // The new holder's sign-in has its own entry, and the old holder's none.
    expect((await listExpiries(afk.id)).filter((e) => e.service === "Kiro" && e.whatLapses.includes(tag)).map((e) => e.whatLapses)).toEqual([
      `${renamed}'s sign-in, held by ${next.name}`,
    ]);
  });

  it("is an Admin at All clients' to start, and a person's alone", async () => {
    const tag = Math.random().toString(36).slice(2, 8);
    const member = await signInPerson({ issuer: "https://idp.test", subject: `m-${tag}`, name: `M ${tag}` });
    const body = { idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start" };
    expect((await START(req("/api/accounts/sign-in", "POST", as(member.id, MEMBER), body))).status).toBe(403);
    expect((await START(req("/api/accounts/sign-in", "POST", { [PERSON_HEADER]: "driver:proof", [SIGHT_HEADER]: ALL_ADMIN }, body))).status).toBe(403);
    // A Region from the request in any other form is refused before anything is called.
    const bad = await START(req("/api/accounts/sign-in", "POST", as(member.id, ALL_ADMIN), { ...body, idcRegion: "evil.example" }));
    expect(bad.status).toBe(400);
  });

  it("keeps nothing where the person no longer may hold it at the finish", async () => {
    const tag = Math.random().toString(36).slice(2, 8);
    const admin = await signInPerson({ issuer: "https://idp.test", subject: `gone-${tag}`, name: `Gone ${tag}` });
    const started = await START(req("/api/accounts/sign-in", "POST", as(admin.id), { idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start" }));
    const { signIn } = (await started.json()) as { signIn: SignInView };
    await view(signIn.id, admin.id);
    const name = `Kiro demoted ${tag}`;
    // Their Admin at All clients ended while they approved it.
    const res = await FINISH(req(`/api/accounts/sign-in/${signIn.id}`, "POST", as(admin.id, MEMBER), { profileArn: IDC_STANDIN_PROFILE_ARN, name }), params(signIn.id));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ signIn: { id: signIn.id, state: "ended", ending: "notHolder" } });
    expect((await listAccounts()).some((a) => a.name === name)).toBe(false);
  });
});
