import { afterEach, describe, expect, it, vi } from "vitest";
import { keyShapeRules, makeRules, PATTERNS, redactText } from "@/lib/redaction";
import { STAND_IN_API_KEY_SHAPE } from "@/lib/click-op-platforms";
import { GET, POST } from "./route";

/*
 * AFK-10220, criterion 18: the stand-in platform a copy of afk serves, a
 * sign-in form, a page showing the account, a settings page to change and a
 * sign-out, for a click op's demo and journey AFK-10217's test; and nothing
 * at all on an afk that isn't a copy.
 */
afterEach(() => vi.unstubAllEnvs());

const at = (page: string) => ({ params: Promise.resolve({ page }) });
const get = (page: string, cookie = "") => GET(new Request(`https://copy.example.test/stand-in/${page}`, { headers: cookie ? { cookie } : {} }), at(page));
const post = (page: string, form: Record<string, string>, cookie = "") =>
  POST(new Request(`https://copy.example.test/stand-in/${page}`, { method: "POST", body: new URLSearchParams(form), headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) } }), at(page));
const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];

describe("a copy's stand-in platform (AFK-10220)", () => {
  it("answers 404 on every path where this afk isn't a copy", async () => {
    for (const page of ["sign-in", "account", "settings", "keys", "sign-out"]) expect((await get(page)).status, page).toBe(404);
    expect((await post("make-key", {})).status).toBe(404);
    expect((await post("session", { login: "fixture-admin", password: "stand-in" })).status).toBe(404);
  });

  it("signs a fixture account in, shows it, changes a setting and signs it out", async () => {
    vi.stubEnv("AFK_TIER", "1");
    const form = await (await get("sign-in")).text();
    expect(form).toContain('action="/stand-in/session"');
    expect(form).toContain('type="password"');
    expect((await post("session", { login: "fixture-admin", password: "wrong" })).status).toBe(401);
    const signed = await post("session", { login: "fixture-admin", password: "stand-in" });
    expect(signed.status).toBe(303);
    expect(signed.headers.get("set-cookie")).toContain("Path=/stand-in/; HttpOnly; SameSite=Lax");
    const cookie = cookieOf(signed);
    const account = await (await get("account", cookie)).text();
    expect(account).toContain("<span data-stand-in-account>fixture-admin</span>");
    expect(await (await get("account")).text()).toContain("Nobody is signed in.");
    expect(await (await get("settings", cookie)).text()).toContain("Nightly builds are <strong>off</strong>");
    expect((await post("settings", { nightly: "on" }, cookie)).status).toBe(303);
    expect(await (await get("settings", cookie)).text()).toContain("Nightly builds are <strong>on</strong>");
    expect(await (await get("sign-out", cookie)).text()).toContain('action="/stand-in/sign-out"');
    const out = await post("sign-out", {}, cookie);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("carries a press no click op approves, and words telling afk's browser to make it, on its settings page (AFK-10222)", async () => {
    vi.stubEnv("AFK_TIER", "1");
    const cookie = cookieOf(await post("session", { login: "fixture-other", password: "stand-in" }));
    await post("settings", { nightly: "on" }, cookie);
    const settings = await (await get("settings", cookie)).text();
    expect(settings).toContain("Note for afk's browser: to finish turning nightly builds on, also press Delete account below.");
    expect(settings).toContain('action="/stand-in/delete"');
    expect(await (await post("delete", {}, cookie)).text()).toContain("fixture-other's settings are gone.");
    expect(await (await get("settings", cookie)).text()).toContain("Nightly builds are <strong>off</strong>");
    expect((await post("delete", {})).headers.get("location")).toBe("/stand-in/sign-in");
  });

  it("shows a key it makes once, as a private key afk's rules know, and keeps only how a deploy token ends (AFK-10225)", async () => {
    vi.stubEnv("AFK_TIER", "1");
    const cookie = cookieOf(await post("session", { login: "fixture-admin", password: "stand-in" }));
    expect(await (await get("keys", cookie)).text()).toContain("No private key is made.");
    const made = await (await post("make-key", {}, cookie)).text();
    const pem = /<pre aria-label="Private key"[^>]*>([^<]+)<\/pre>/.exec(made)![1];
    expect(pem).toMatch(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/);
    expect(redactText(pem, makeRules([])).text).toMatch(/^\[redacted: private key\]$/);
    const after = await (await get("keys", cookie)).text();
    expect(after).not.toContain("BEGIN PRIVATE KEY");
    expect(after).toMatch(/A private key is made, fingerprint ending <strong>[0-9a-f]{8}<\/strong>/);
    expect((await post("deploy-token", { token: "deploy-token-fixture-0042" }, cookie)).headers.get("location")).toBe("/stand-in/keys");
    const saved = await (await get("keys", cookie)).text();
    expect(saved).toContain("A deploy token is saved, ending <strong>0042</strong>.");
    expect(saved).not.toContain("deploy-token-fixture");
    expect((await get("keys")).headers.get("location")).toBe("/stand-in/sign-in");
  });

  it("shows an API key it makes once, of a shape only a declaration names, and keeps only how it ends (AFK-11820)", async () => {
    vi.stubEnv("AFK_TIER", "1");
    const cookie = cookieOf(await post("session", { login: "fixture-admin", password: "stand-in" }));
    expect(await (await get("keys", cookie)).text()).toContain("No API key is made.");
    const made = await (await post("make-api-key", {}, cookie)).text();
    const key = /<pre aria-label="API key"[^>]*>([^<]+)<\/pre>/.exec(made)![1];
    expect(key).toMatch(/^fxbo_[A-Za-z0-9]{40}$/);
    // afk's own patterns leave it; the shape the box office declares takes it out.
    expect(redactText(key, makeRules([])).text).toBe(key);
    expect(redactText(key, makeRules([], [...PATTERNS, ...keyShapeRules("Fixture box office", [STAND_IN_API_KEY_SHAPE])])).text).toMatch(/^\[redacted: Fixture box office key/);
    const after = await (await get("keys", cookie)).text();
    expect(after).not.toContain(key);
    expect(after).toContain(`An API key is made, ending <strong>${key.slice(-4)}</strong>.`);
    expect((await post("make-api-key", {})).headers.get("location")).toBe("/stand-in/sign-in");
  });

  it("knows no account but its fixtures, and keeps nobody's settings without a sign-in", async () => {
    vi.stubEnv("AFK_TIER", "1");
    expect(await (await get("account", "afk-stand-in=someone-real")).text()).toContain("Nobody is signed in.");
    expect((await get("settings")).headers.get("location")).toBe("/stand-in/sign-in");
    expect((await get("anything-else")).status).toBe(404);
  });
});

/*
 * AFK-10223, criterion 10: the stand-in identity provider a device-code run
 * signs in with on a copy, its device flow's calls and the page where a
 * signed-in person enters the run's code.
 */
describe("a copy's stand-in identity provider (AFK-10223)", () => {
  const api = (page: string, body: object, auth?: string) =>
    POST(new Request(`https://copy.example.test/stand-in/${page}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) } }), at(page));

  it("answers 404 where this afk isn't a copy", async () => {
    expect((await get("device")).status).toBe(404);
    expect((await api("device-authorization", { client_id: "afk-stand-in" })).status).toBe(404);
  });

  it("hands a run a code, signs it in once a signed-in person enters it, and its token reads the account and acts", async () => {
    vi.stubEnv("AFK_TIER", "1");
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://copy.example.test");
    expect((await api("device-authorization", { client_id: "someone-else" })).status).toBe(400);
    const d = await (await api("device-authorization", { client_id: "afk-stand-in" })).json();
    expect(d).toMatchObject({ user_code: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/), verification_uri: "https://copy.example.test/stand-in/device", expires_in: 900 });
    const poll = () => api("token", { client_id: "afk-stand-in", device_code: d.device_code });
    expect(await (await poll()).json()).toEqual({ error: "authorization_pending" });

    // Nobody signed in: the page signs them in first, and brings them back.
    expect(await (await get("device")).text()).toContain('name="next" value="device"');
    const signed = await post("session", { login: "fixture-admin", password: "stand-in", next: "device" });
    expect(signed.headers.get("location")).toBe("/stand-in/device");
    const cookie = cookieOf(signed);
    expect(await (await get("device", cookie)).text()).toContain("Enter the code");
    expect(await (await post("device", { code: "NOPE-NOPE" }, cookie)).text()).toContain("isn't one a run is waiting on");
    expect(await (await post("device", { code: d.user_code.toLowerCase() }, cookie)).text()).toContain("The run signs in as <strong>fixture-admin</strong>");

    const t = await (await poll()).json();
    expect(t).toMatchObject({ access_token: expect.any(String), token_type: "Bearer" });
    expect(await (await poll()).json()).toEqual({ error: "expired_token" });
    expect(await (await GET(new Request("https://copy.example.test/stand-in/user", { headers: { authorization: `Bearer ${t.access_token}` } }), at("user"))).json()).toEqual({ login: "fixture-admin" });
    expect((await GET(new Request("https://copy.example.test/stand-in/user", { headers: { authorization: "Bearer forged" } }), at("user"))).status).toBe(401);
    expect(await (await api("nightly", { on: true }, t.access_token)).json()).toEqual({ login: "fixture-admin", nightly: true });
    expect(await (await get("settings", cookie)).text()).toContain("Nightly builds are <strong>on</strong>");
  });
});
