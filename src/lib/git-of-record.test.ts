import { generateKeyPairSync, createVerify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appCloneRefusal,
  appJwt,
  appOwnerNow,
  cloneAsApp,
  appManifest,
  convertManifest,
  forgetInstallations,
  gitAsApp,
  gitWithFreshTokens,
  installations,
  installationsReadAt,
  keptInstallations,
  landReachOf,
  rereadInstallations,
  newManifestState,
  READING_DEADLINE_MS,
  READING_HOLD_MS,
  parseOptIn,
  publicApp,
  publishReachOf,
  reachOf,
  readApp,
  recordHost,
  recordRoute,
  refusedRepo,
  refusedTokenRetry,
  releasePermission,
  takeManifestState,
  writeApp,
  type Fetch,
  type GitHubAppSecret,
  type Installation,
} from "./git-of-record";
import { landingLine } from "./context";
import { requestNote, withRequestNote } from "./request-note";
import { countStatements, inCountedCall } from "./store/connection";
import { CALLS_ASSERTED, CALLS_RISE } from "./test-shape-gate";
import { LISTED_RISE } from "./listed-times";
import { SUITE_REACH_RISE } from "./suite-reach/words";

// A secrets directory of this file's own, since a test here writes the App where afk reads it (AFK-8984).
vi.hoisted(() => {
  process.env.AFK_SECRETS_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "afk-gor-secrets-"));
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const app: GitHubAppSecret = {
  appId: 42,
  slug: "afk-test",
  name: "afk-test",
  htmlUrl: "https://github.com/apps/afk-test",
  clientId: null,
  owner: "laurence79",
  pem,
  createdAt: "2026-10-09T00:00:00.000Z",
};

/** A GitHub stand-in: each route answers from the table, and calls are kept. */
function fakeGitHub(routes: Record<string, (body: unknown) => [number, unknown]>) {
  const calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  const doFetch = (async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input).replace("https://api.github.com", "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, auth: headers.authorization ?? null, body });
    const key = `${method} ${url.split("?")[0]}`;
    const route = routes[key];
    const [status, data] = route ? route(body) : [404, { message: `no route ${key}` }];
    return new Response(JSON.stringify(data), { status });
  }) as unknown as Fetch;
  return { doFetch, calls };
}

describe("the App's secret", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-gor-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is written at mode 600 and read back, and its public face carries no key", async () => {
    const file = path.join(dir, "secrets", "github-app.json");
    expect(readApp(file)).toBeNull();
    await writeApp(app, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(readApp(file)).toEqual(app);
    expect(JSON.stringify(publicApp(app))).not.toContain("PRIVATE KEY");
  });
});

describe("appJwt", () => {
  it("is RS256, signed with the App's key, issued by its id, and short-lived", () => {
    const jwt = appJwt(app, 1_000_000);
    const [h, p, sig] = jwt.split(".");
    const decode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());
    expect(decode(h)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(p)).toEqual({ iat: 999_940, exp: 1_000_540, iss: "42" });
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
  });
});

describe("the App's owner now (AFK-11839)", () => {
  it("is the account GitHub's GET /app names, asked as the App and kept for the reading's hold, whatever the record says", async () => {
    const gh = fakeGitHub({ "GET /app": () => [200, { owner: { login: "fixture-org" } }] });
    const moved = { ...app, appId: 9101 };
    expect(await appOwnerNow(moved, gh.doFetch)).toBe("fixture-org");
    expect(await appOwnerNow(moved, gh.doFetch)).toBe("fixture-org");
    expect(gh.calls.map((c) => [c.method, c.url, c.auth?.startsWith("Bearer ")])).toEqual([["GET", "/app", true]]);
  });

  it("asks GitHub again once the hold ends, so a later transfer is seen", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse("2026-11-30T01:00:00Z"));
      let login = "fixture-org";
      const gh = fakeGitHub({ "GET /app": () => [200, { owner: { login } }] });
      const moved = { ...app, appId: 9104 };
      expect(await appOwnerNow(moved, gh.doFetch)).toBe("fixture-org");
      login = "fixture-org-2";
      vi.setSystemTime(Date.parse("2026-11-30T01:00:00Z") + READING_HOLD_MS - 1);
      expect(await appOwnerNow(moved, gh.doFetch)).toBe("fixture-org");
      vi.setSystemTime(Date.parse("2026-11-30T01:00:00Z") + READING_HOLD_MS);
      expect(await appOwnerNow(moved, gh.doFetch)).toBe("fixture-org-2");
      expect(gh.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws where GitHub refuses or names no owner, and keeps nothing", async () => {
    const refusing = fakeGitHub({ "GET /app": () => [401, { message: "Bad credentials" }] });
    await expect(appOwnerNow({ ...app, appId: 9102 }, refusing.doFetch)).rejects.toThrow(/Reading the App's owner failed: GitHub said 401 Bad credentials/);
    const ownerless = fakeGitHub({ "GET /app": () => [200, { id: 9103 }] });
    await expect(appOwnerNow({ ...app, appId: 9103 }, ownerless.doFetch)).rejects.toThrow(/Reading the App's owner failed/);
    await expect(appOwnerNow({ ...app, appId: 9103 }, ownerless.doFetch)).rejects.toThrow();
    expect(ownerless.calls).toHaveLength(2);
  });
});

describe("the manifest", () => {
  it("asks for Contents (write), Metadata (read) and Actions (read) only, never Administration or pull requests, and is public", () => {
    const m = appManifest("https://afk.example.ts.net/");
    expect(m.default_permissions).toEqual({ contents: "write", metadata: "read", actions: "read" });
    expect(JSON.stringify(m)).not.toContain("administration");
    expect(m.public).toBe(true);
    expect(m.redirect_url).toBe("https://afk.example.ts.net/api/git-of-record/github/created");
    expect(m).not.toHaveProperty("hook_attributes");
  });

  it("is answered only with a state afk handed out, once", () => {
    const state = newManifestState();
    expect(takeManifestState("nope")).toBe(false);
    expect(takeManifestState(state)).toBe(true);
    expect(takeManifestState(state)).toBe(false);
  });

  it("converts its code into the App and its key", async () => {
    const { doFetch, calls } = fakeGitHub({
      "POST /app-manifests/abc/conversions": () => [
        201,
        { id: 7, slug: "afk-laurence79", name: "afk-laurence79", html_url: "https://github.com/apps/afk-laurence79", client_id: "Iv1", owner: { login: "laurence79" }, pem },
      ],
    });
    const got = await convertManifest("abc", doFetch);
    expect(got).toMatchObject({ appId: 7, slug: "afk-laurence79", owner: "laurence79", pem });
    expect(calls[0].auth).toBeNull();
  });
});

describe("which repos the App lands", () => {
  const installs: Installation[] = [
    { id: 1, owner: "laurence79", selection: "selected", repos: ["afk"] },
    { id: 2, owner: "acme", selection: "all", repos: ["shop-api", "shop-ui"] },
  ];

  it("reaches a GitHub repo under an installed owner it was given, by any URL form", () => {
    expect(reachOf("git@github.com:laurence79/afk.git", installs)).toEqual({ owner: "laurence79", repo: "afk", installationId: 1 });
    expect(reachOf("https://github.com/acme/shop-api", installs)?.installationId).toBe(2);
    expect(reachOf("https://github.com/laurence79/other", installs)).toBeNull();
    expect(reachOf("https://github.com/initech/x", installs)).toBeNull();
    expect(reachOf("https://gitlab.com/laurence79/afk", installs)).toBeNull();
    expect(reachOf(null, installs)).toBeNull();
  });

  it("routes by the repo's own landing: main, or as before where it holds its push", () => {
    const afk = { remoteUrl: "git@github.com:laurence79/afk.git", autoPush: true };
    const lands = [{ installationId: 1, owner: "laurence79", repos: ["afk"] }];
    expect(recordRoute(afk, installs, lands)).toBe("app-main");
    expect(recordRoute({ ...afk, autoPush: false }, installs, lands)).toBe("own");
    expect(recordRoute(afk, [], lands)).toBe("own");
  });

  it("moves a repo onto the App only once a land use of its installation names it (AFK-9812)", () => {
    const shopApi = { remoteUrl: "https://github.com/acme/shop-api", autoPush: true };
    expect(recordRoute(shopApi, installs, [])).toBe("own");
    expect(recordRoute(shopApi, installs, [{ installationId: 2, owner: "acme", repos: ["shop-api"] }])).toBe("app-main");
    // Another repo of the owner, or another installation's use, moves nothing.
    expect(recordRoute(shopApi, installs, [{ installationId: 2, owner: "acme", repos: ["shop-ui"] }])).toBe("own");
    expect(recordRoute(shopApi, installs, [{ installationId: 1, owner: "acme", repos: ["shop-api"] }])).toBe("own");
    expect(landReachOf(shopApi.remoteUrl, [{ installationId: 2, owner: "ACME", repos: ["shop-api"] }], installs)).toEqual({ owner: "acme", repo: "shop-api", installationId: 2 });
    expect(parseOptIn("not json")).toEqual(new Set());
    expect(parseOptIn('{"a":1}')).toEqual(new Set());
  });

  it("ignores an installation on an owner afk doesn't act on", async () => {
    forgetInstallations();
    const { doFetch } = fakeGitHub({
      "GET /app/installations": () => [
        200,
        [
          { id: 1, account: { login: "laurence79" }, repository_selection: "selected" },
          { id: 9, account: { login: "someone-else" }, repository_selection: "all" },
        ],
      ],
      "POST /app/installations/1/access_tokens": () => [201, { token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }],
      "GET /installation/repositories": () => [200, { repositories: [{ name: "afk" }] }],
    });
    const got = await installations({ app, doFetch, fresh: true, owners: ["laurence79"] });
    expect(got).toEqual([{ id: 1, owner: "laurence79", selection: "selected", repos: ["afk"], permissions: {} }]);
    forgetInstallations();
  });

  it("lets a repo release into a protected main only where its installation holds Pull requests (write) (AFK-1060)", async () => {
    const repo = { name: "afk", remoteUrl: "git@github.com:laurence79/afk.git" };
    const answer = (permissions: Record<string, string>) =>
      fakeGitHub({
        "GET /app/installations": () => [200, [{ id: 1, account: { login: "laurence79" }, repository_selection: "selected", permissions }]],
        "POST /app/installations/1/access_tokens": () => [201, { token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }],
        "GET /installation/repositories": () => [200, { repositories: [{ name: "afk" }] }],
      }).doFetch;
    const opts = { app, owners: ["laurence79"] };
    const lands = [{ installationId: 1, owner: "laurence79", repos: ["afk", "x"] }];
    expect(await releasePermission(repo, lands, { ...opts, doFetch: answer({ contents: "write", metadata: "read" }) })).toMatch(/holds Pull requests \(none\), and a release needs Pull requests \(write\)/);
    expect(await releasePermission(repo, lands, { ...opts, doFetch: answer({ contents: "write", pull_requests: "read" }) })).toMatch(/holds Pull requests \(read\)/);
    expect(await releasePermission(repo, lands, { ...opts, doFetch: answer({ contents: "write", pull_requests: "write" }) })).toBeNull();
    expect(await releasePermission({ name: "x", remoteUrl: "git@github.com:laurence79/x.git" }, lands, { ...opts, doFetch: answer({ pull_requests: "write" }) })).toMatch(/reaches x/);
    // No land use names it, whatever the installation grants.
    expect(await releasePermission(repo, [], { ...opts, doFetch: answer({ pull_requests: "write" }) })).toMatch(/no land use/);
    expect(await releasePermission(repo, lands, { app: null })).toMatch(/no GitHub App/);
    forgetInstallations();
  });
});

describe("the reading a look takes (AFK-5336)", () => {
  const owners = ["laurence79"];

  /**
   * GitHub whose listing of installations is held until `release()`, and
   * then answers with these repos; `calls` counts each listing asked for.
   */
  function heldGitHub(repos: string[], status = 200) {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const doFetch = (async (input: string) => {
      const url = String(input).replace("https://api.github.com", "");
      if (url.startsWith("/app/installations?")) {
        calls++;
        await held;
        if (status !== 200) return new Response(JSON.stringify({ message: "Bad credentials" }), { status });
        return new Response(JSON.stringify([{ id: 1, account: { login: "laurence79" }, repository_selection: "selected" }]), { status: 200 });
      }
      if (url.startsWith("/app/installations/1/access_tokens")) {
        return new Response(JSON.stringify({ token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 });
      }
      if (url.startsWith("/installation/repositories")) return new Response(JSON.stringify({ repositories: repos.map((name) => ({ name })) }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as unknown as Fetch;
    return { doFetch, release, calls: () => calls };
  }

  async function readOnce(repos: string[]) {
    const gh = heldGitHub(repos);
    gh.release();
    await installations({ app, doFetch: gh.doFetch, owners, fresh: true });
  }

  /** Settles every promise queued so far, and the ones they queue. */
  const settle = () => new Promise((r) => setTimeout(r, 20));

  beforeEach(() => forgetInstallations());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    forgetInstallations();
  });

  it("answers a look from the last reading while GitHub is held, and refreshes it off the look", async () => {
    await readOnce(["afk"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + READING_HOLD_MS + 1 });
    const gh = heldGitHub(["afk", "afk-deploy"]);
    const look = await keptInstallations({ app, doFetch: gh.doFetch, owners });
    expect(look).toMatchObject({ installs: [{ owner: "laurence79", repos: ["afk"] }], error: null, refreshing: true });
    expect(gh.calls()).toBe(1);
    gh.release();
    await settle();
    expect(await keptInstallations({ app, doFetch: gh.doFetch, owners })).toMatchObject({ installs: [{ repos: ["afk", "afk-deploy"] }], refreshing: false });
    expect(gh.calls()).toBe(1);
  });

  it("refreshes on `refresh` within the five minutes, and two refreshes ask GitHub once", async () => {
    await readOnce(["afk"]);
    const gh = heldGitHub(["afk", "afk-deploy"]);
    // A tab coming back fires `focus` and `visibilitychange` together.
    const [a, b] = await Promise.all([keptInstallations({ app, doFetch: gh.doFetch, owners, refresh: true }), keptInstallations({ app, doFetch: gh.doFetch, owners, refresh: true })]);
    for (const look of [a, b]) expect(look).toMatchObject({ installs: [{ repos: ["afk"] }], refreshing: true });
    expect(gh.calls()).toBe(1);
    gh.release();
    await settle();
    expect((await keptInstallations({ app, owners })).installs[0].repos).toEqual(["afk", "afk-deploy"]);
    // Within the five minutes a plain look asks nothing.
    expect((await keptInstallations({ app, doFetch: gh.doFetch, owners })).refreshing).toBe(false);
    expect(gh.calls()).toBe(1);
  });

  it("waits on GitHub only where the server holds no reading", async () => {
    const gh = heldGitHub(["afk"]);
    let answered = false;
    const look = keptInstallations({ app, doFetch: gh.doFetch, owners }).then((l) => ((answered = true), l));
    await settle();
    expect(answered).toBe(false);
    gh.release();
    expect(await look).toMatchObject({ installs: [{ repos: ["afk"] }], refreshing: false, error: null });
  });

  it("keeps the reading where a refresh fails, and says GitHub refused beside it", async () => {
    await readOnce(["afk"]);
    const at = installationsReadAt();
    const gh = heldGitHub([], 401);
    gh.release();
    await keptInstallations({ app, doFetch: gh.doFetch, owners, refresh: true });
    await settle();
    const look = await keptInstallations({ app, owners });
    expect(look.installs[0].repos).toEqual(["afk"]);
    expect(look.at).toBe(at);
    expect(look.error).toMatch(/Listing the App's installations failed: GitHub said 401 Bad credentials/);
    // The next reading that lands clears it.
    await readOnce(["afk"]);
    expect((await keptInstallations({ app, owners })).error).toBeNull();
  });

  it("ends a reading's calls at the deadline, and frees the slot for the next one", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const hung = (async (_: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as Fetch;
    const reading = installations({ app, doFetch: hung, owners, fresh: true });
    expect(timeout).toHaveBeenCalledWith(READING_DEADLINE_MS);
    deadline.abort();
    await expect(reading).rejects.toThrow(`GitHub didn't answer within ${READING_DEADLINE_MS / 1000} s listing the App's installations`);
    timeout.mockRestore();
    const gh = heldGitHub(["afk"]);
    gh.release();
    expect((await installations({ app, doFetch: gh.doFetch, owners, fresh: true }))[0].repos).toEqual(["afk"]);
    expect(gh.calls()).toBe(1);
  });

  it("shares the reading, its flight and its generation between two copies of the module, as the clock's bundle and the route's are", async () => {
    vi.resetModules();
    const other = await import("./git-of-record");
    expect(other.installations).not.toBe(installations);
    // A reading one copy takes, the other reads.
    await readOnce(["afk"]);
    expect(other.installationsReadAt()).toBe(installationsReadAt());
    expect((await other.keptInstallations({ app, owners })).installs[0].repos).toEqual(["afk"]);
    // A refresh one copy starts, the other joins.
    const gh = heldGitHub(["afk", "afk-deploy"]);
    expect(await keptInstallations({ app, doFetch: gh.doFetch, owners, refresh: true })).toMatchObject({ refreshing: true });
    expect(await other.keptInstallations({ app, doFetch: gh.doFetch, owners, refresh: true })).toMatchObject({ refreshing: true });
    expect(gh.calls()).toBe(1);
    // Forgotten through one copy, the other's reading in flight writes nothing.
    other.forgetInstallations();
    gh.release();
    await settle();
    expect(installationsReadAt()).toBeNull();
    expect(gh.calls()).toBe(1);
  });

  it("answers the look after a write from the reading held, refreshing, and the next look once the fresh reading lands (AFK-12686)", async () => {
    await readOnce(["afk"]);
    const gh = heldGitHub(["afk", "afk-deploy"]);
    rereadInstallations({ app, doFetch: gh.doFetch, owners });
    const look = await keptInstallations({ app, doFetch: gh.doFetch, owners });
    expect(look).toMatchObject({ installs: [{ repos: ["afk"] }], error: null, refreshing: true });
    // A caller that acts on the reading waits for the fresh one rather than take the stale one.
    let acted: Installation[] | null = null;
    const acting = installations({ app, doFetch: gh.doFetch, owners }).then((i) => (acted = i));
    await settle();
    expect(acted).toBeNull();
    gh.release();
    await acting;
    expect(acted![0].repos).toEqual(["afk", "afk-deploy"]);
    expect(await keptInstallations({ app, doFetch: gh.doFetch, owners })).toMatchObject({ installs: [{ repos: ["afk", "afk-deploy"] }], refreshing: false });
    expect(gh.calls()).toBe(1);
  });

  it("writes nothing from a reading begun before the write, after it (AFK-12686)", async () => {
    await readOnce(["afk"]);
    const before = heldGitHub(["before"]);
    const reading = installations({ app, doFetch: before.doFetch, owners, fresh: true });
    const after = heldGitHub(["after"]);
    rereadInstallations({ app, doFetch: after.doFetch, owners });
    before.release();
    await reading;
    expect(await keptInstallations({ app, owners })).toMatchObject({ installs: [{ repos: ["afk"] }], refreshing: true });
    after.release();
    await settle();
    expect((await keptInstallations({ app, owners })).installs[0].repos).toEqual(["after"]);
  });

  it("holds an empty reading in place of the last one for a new App, while the fresh one lands (AFK-12686)", async () => {
    await readOnce(["afk"]);
    const gh = heldGitHub(["afk-deploy"]);
    rereadInstallations({ app, doFetch: gh.doFetch, owners, none: true });
    const look = await keptInstallations({ app, owners });
    expect(look).toMatchObject({ installs: [], elsewhere: [], error: null, refreshing: true });
    expect(look.at).not.toBeNull();
    gh.release();
    await settle();
    expect((await keptInstallations({ app, owners })).installs[0].repos).toEqual(["afk-deploy"]);
  });

  it("starts another reading at the next look where the one a write started failed (AFK-12686)", async () => {
    await readOnce(["afk"]);
    const refused = heldGitHub([], 401);
    refused.release();
    rereadInstallations({ app, doFetch: refused.doFetch, owners });
    await settle();
    // The failed reading is in flight no more; the look starts the next one, beside the refusal.
    const gh = heldGitHub(["afk", "afk-deploy"]);
    const look = await keptInstallations({ app, doFetch: gh.doFetch, owners });
    expect(look).toMatchObject({ installs: [{ repos: ["afk"] }], refreshing: true });
    expect(look.error).toMatch(/GitHub said 401 Bad credentials/);
    expect(gh.calls()).toBe(1);
    gh.release();
    await settle();
    expect((await keptInstallations({ app, owners })).installs[0].repos).toEqual(["afk", "afk-deploy"]);
  });

  it("reads none of the write's request or count while it reads GitHub again (AFK-12686)", async () => {
    await readOnce(["afk"]);
    const seen: { note: boolean; counted: boolean }[] = [];
    const gh = heldGitHub(["afk"]);
    const doFetch = ((input: string, init?: RequestInit) => (seen.push({ note: requestNote() !== undefined, counted: inCountedCall() }), gh.doFetch(input, init))) as Fetch;
    await withRequestNote({ statements: 0, bytes: null }, () => countStatements(async () => rereadInstallations({ app, doFetch, owners })));
    gh.release();
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s.note && !s.counted)).toBe(true);
  });

  it("drops a reading in flight when the installations are forgotten", async () => {
    const gh = heldGitHub(["afk"]);
    const reading = installations({ app, doFetch: gh.doFetch, owners, fresh: true });
    forgetInstallations();
    gh.release();
    await reading;
    expect(installationsReadAt()).toBeNull();
  });
});

describe("a published repo's reach (AFK-1652)", () => {
  const installs: Installation[] = [{ id: 1, owner: "laurence79", selection: "all", repos: ["afk", "afk-record"] }];

  it("reaches a repo a publish target names, under an owner afk acts on, and nothing no remote and no target names", () => {
    expect(publishReachOf("laurence79/afk", ["laurence79/afk"], installs)).toEqual({ owner: "laurence79", repo: "afk", installationId: 1 });
    expect(publishReachOf("Laurence79/AFK", ["laurence79/afk"], installs)?.installationId).toBe(1);
    // Installed, but named by no target: the App doesn't act on it.
    expect(publishReachOf("laurence79/afk-record", ["laurence79/afk"], installs)).toBeNull();
    // Named by a target, but under an owner the App isn't installed on (or afk doesn't act on).
    expect(publishReachOf("initech/afk", ["initech/afk"], installs)).toBeNull();
  });
});

describe("the landing line", () => {
  it("names push_main where the App lands main, and never a pull request (AFK-742)", () => {
    expect(landingLine({ autoPush: true }, "app-main")).toContain("push_main");
    expect(landingLine({ autoPush: true }, "own")).toMatch(/^Landing: direct to main \(`git merge --ff-only`\), the default\. Commits: /);
    expect(landingLine({ autoPush: false }, "own")).toContain("PUSH HELD");
    for (const route of ["app-main", "own"] as const) {
      for (const lander of [false, true]) expect(landingLine({ autoPush: true, lander }, route)).not.toMatch(/pull request/i);
    }
  });

  it("names a repo's push branch on every route (AFK-10294)", () => {
    const pb = { pushBranch: "afk/line" };
    expect(landingLine({ autoPush: true, ...pb }, "app-main")).toMatch(/^Landing: direct to main \(`git merge --ff-only`\), then push_main: afk's GitHub App pushes this repo's main to `afk\/line` on GitHub, never to main, so `git push origin main` is refused\. Commits: /);
    expect(landingLine({ autoPush: true, ...pb }, "host", { clientName: "Acme", name: "git.example.com" })).toMatch(/then push_main: afk pushes this repo's main to `afk\/line` on its host through .*, never to main, so `git push origin main` is refused\./);
    expect(landingLine({ autoPush: true, ...pb }, "own")).toMatch(/then `git push origin HEAD:refs\/heads\/afk\/line` from main: this repo's main goes to `afk\/line` on its git of record, never to main\./);
    expect(landingLine({ autoPush: false, ...pb }, "own")).toMatch(/PUSH HELD.* Push branch: a person's Push from the app sends this repo's main to `afk\/line` on its git of record in place of main/);
    expect(landingLine({ autoPush: true, lander: true, ...pb }, "host")).toMatch(/^Landing: through `land`\..* Push branch: every push sends this repo's main to `afk\/line` on its git of record in place of main, creating it where it is missing, and nothing afk does writes main there\. Commits: /);
    expect(landingLine({ autoPush: false, lander: true, ...pb }, "host")).toMatch(/PUSH HELD.* Push branch: a person's Push from the app sends/);
    // Without one, the lines are as they were.
    expect(landingLine({ autoPush: true, pushBranch: null }, "own")).toMatch(/^Landing: direct to main \(`git merge --ff-only`\), the default\. Commits: /);
  });

  it("says a repo that lands through pull requests opens one in place of the push, after every gate (AFK-10411)", () => {
    const line = landingLine({ autoPush: true, lander: true, pullRequests: { merge: "checks", method: "rebase" } }, "host");
    expect(line).toMatch(/^Landing: through `land`, by pull request\. .*unless a person retired the journey \(AFK-1852\), and then opens a pull request on GitHub instead of pushing main\. afk merges it by rebase once the repo's rules and every check on it pass, or adds it to main's merge queue where main needs one, and wakes you with a failed check, a review or comment on your latest push, a conflict, a person's commit, a close or the queue removing it\. Land again on the same branch to push your fix to the same pull request; answer a review or comment with `reply_on_pull_request`, which posts as afk for your todo\. /);
    expect(line).not.toMatch(/pushes it to the git of record/);
    // Each merge rule says when afk merges (AFK-10417).
    expect(landingLine({ autoPush: true, lander: true, pullRequests: { merge: "rules", method: "rebase" } }, "host")).toContain(
      "afk merges it by rebase as soon as the repo's rules allow, whatever checks they don't require, or adds it to main's merge queue where main needs one, and wakes you",
    );
    expect(landingLine({ autoPush: true, lander: true, pullRequests: { merge: "auto", method: "rebase" } }, "host")).toContain(
      "afk merges it through GitHub's auto-merge, by rebase, once the repo's rules allow, or adds it to main's merge queue where main needs one, and wakes you",
    );
  });

  it("names land on a repo on the lander, whatever its route (AFK-648)", () => {
    expect(landingLine({ autoPush: true, lander: true }, "own")).toMatch(/^Landing: through `land`\. .*confirm.*pushes it to the git of record/);
    expect(landingLine({ autoPush: true, lander: true }, "app-main")).not.toContain("push_main");
    expect(landingLine({ autoPush: false, lander: true }, "own")).toMatch(/^Landing: through `land`, PUSH HELD/);
  });

  it("points every route at the repo's own commit rule, and the lander's at its trailer (AFK-2219)", () => {
    for (const route of ["app-main", "own"] as const) {
      for (const autoPush of [false, true]) {
        for (const lander of [false, true]) {
          const line = landingLine({ autoPush, lander }, route);
          expect(line).toContain("Commits: follow the `# Commits` section of this repo's AGENTS.md, and where it has none, write like main's recent log.");
          if (lander) expect(line).toContain("the lander's `Afk-Todo` trailer points to, so a body describes what the commit did, never the todo again");
          else expect(line).not.toContain("Afk-Todo");
        }
      }
    }
    // It sits with the landing itself, ahead of what a DCO or public repo adds.
    expect(landingLine({ autoPush: true, lander: true, dco: true, public: true }, "own")).toMatch(/never the todo again\. DCO: .* Public: /);
  });

  // asking for a Verify scans the branch with gitleaks first, so the line names that refusal beside the others (AFK-3541).
  it("names gitleaks among the refusals before a Verify round, on every lander repo", () => {
    for (const autoPush of [false, true]) {
      const line = landingLine({ autoPush, lander: true }, "own");
      expect(line).toMatch(/`wait_for`'s `verify` also refuses, before any round, .*a branch whose commits add a secret gitleaks finds in their files or messages, read with main's \.gitleaks\.toml, /);
    }
    expect(landingLine({ autoPush: true }, "own")).not.toContain("gitleaks");
  });

  // Every product's Dos meet the code-health refusal once their standard has the section, so the line states its rule (AFK-10366).
  it("names the code-health refusal, with the condition that brings it, on every lander repo", () => {
    for (const repo of [{ autoPush: false, lander: true }, { autoPush: true, lander: true }, { autoPush: true, lander: true, pullRequests: { merge: "checks" as const, method: "rebase" as const } }]) {
      expect(landingLine(repo, "own")).toContain(
        `where this product's Verification standard has a Code health section, a branch where afk's code-health reading finds a function, file or duplicated block past a Code health limit that no commit message on the branch explains: a function by its file and name and the name of each limit it is past, in one paragraph or list item, a file by its path and the limit's name, a duplicated block by a path in its group and "duplicated lines", and, where a check of main's .afk/checks.yaml declares \`tests:\`, a branch adding a test that runs past afk's bound in that run with no commit message naming the test file's path, the test's own title and "test time" in one paragraph or list item.`,
      );
    }
    expect(landingLine({ autoPush: true }, "own")).not.toContain("Code health");
  });

  // A Verify ask refuses a rise in the calls a listed test file asserts (AFK-11532), or in its time (AFK-14731), and an import that widens a module (AFK-14849), so every lander repo's line says how a commit explains each.
  it("names the Test shape and suite reach refusals, in the words the gates share, on every lander repo", () => {
    for (const repo of [{ autoPush: false, lander: true }, { autoPush: true, lander: true }, { autoPush: true, lander: true, pullRequests: { merge: "checks" as const, method: "rebase" as const } }]) {
      expect(landingLine(repo, "own")).toContain(`\`wait_for\`'s \`verify\` also refuses a branch that ${CALLS_RISE}, ${LISTED_RISE}, ${SUITE_REACH_RISE}.`);
    }
    expect(landingLine({ autoPush: true }, "own")).not.toContain(CALLS_ASSERTED);
  });

  // A public repo's code reaches people outside its client; it isn't said to be published (AFK-6883).
  it("tells a public repo's sessions its code reaches people outside its client", () => {
    const line = landingLine({ autoPush: true, lander: true, public: true }, "own");
    expect(line).toContain(" Public: this repo's code reaches people outside its client, so the lander refuses a landing that adds another client's name, products, repos, ref prefixes or GitHub owners, or a secret.");
    expect(line).not.toMatch(/published/);
  });
});

describe("gitAsApp", () => {
  let bin: string;
  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "afk-fake-git-"));
  });
  afterEach(() => rmSync(bin, { recursive: true, force: true }));

  it("hands git the App's token in an included mode-600 file, never in its environment, and removes the file after (AFK-859)", async () => {
    const seen = path.join(bin, "seen");
    // A stand-in git that records what it was given: its environment, and the
    // included file's mode and content while the call is live.
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nenv > "${seen}.env"\nls -ln "$GIT_CONFIG_VALUE_0" | cut -c1-10 > "${seen}.mode"\ncat "$GIT_CONFIG_VALUE_0" > "${seen}.config"\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    // A session running the suite has git config of its own in its environment.
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("GIT_CONFIG_")) delete process.env[k];
    process.env.PATH = `${bin}:${saved.PATH}`;
    try {
      await gitAsApp(["ls-remote", "https://github.com/laurence79/afk.git"], bin, "ghs_secretsecret");
    } finally {
      process.env = saved;
    }
    const env = readFileSync(`${seen}.env`, "utf8");
    const basic = Buffer.from("x-access-token:ghs_secretsecret").toString("base64");
    expect(env).not.toContain("ghs_secretsecret");
    expect(env).not.toContain(basic);
    const git = env.split("\n").filter((l) => l.startsWith("GIT_CONFIG_"));
    const file = git.find((l) => l.startsWith("GIT_CONFIG_VALUE_0="))!.slice("GIT_CONFIG_VALUE_0=".length);
    expect(git.sort()).toEqual(["GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=include.path", `GIT_CONFIG_VALUE_0=${file}`]);
    expect(readFileSync(`${seen}.mode`, "utf8").trim()).toBe("-rw-------");
    expect(readFileSync(`${seen}.config`, "utf8")).toBe(`[http "https://github.com/"]\n\textraHeader = Authorization: Basic ${basic}\n`);
    expect(existsSync(file)).toBe(false);
  });
});

describe("a token GitHub's git refuses (AFK-3044)", () => {
  let bin: string;
  let saved: NodeJS.ProcessEnv;
  const delays = refusedTokenRetry.delaysMs;
  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "afk-fake-git-"));
    saved = { ...process.env };
    // A session running the suite has git config of its own in its environment.
    for (const k of Object.keys(process.env)) if (k.startsWith("GIT_CONFIG_")) delete process.env[k];
    process.env.PATH = `${bin}:${saved.PATH}`;
    refusedTokenRetry.delaysMs = [0, 0];
  });
  afterEach(() => {
    process.env = saved;
    refusedTokenRetry.delaysMs = delays;
    rmSync(bin, { recursive: true, force: true });
  });

  /** A stand-in git that answers "Repository not found" while the token it is given is one of `bad`, and logs each token it saw. */
  function fakeGit(bad: string[], pushRefused = false) {
    const cases = bad.map((t) => `*${Buffer.from(`x-access-token:${t}`).toString("base64")}*) echo "remote: Repository not found." >&2; exit 128;;`).join("\n  ");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nc=$(cat "$GIT_CONFIG_VALUE_0")\necho "$c" >> "${bin}/seen"\ncase "$c" in\n  ${cases}\nesac\n${pushRefused ? 'echo "! [rejected] main -> main (non-fast-forward)" >&2; exit 1' : 'echo "abc123\trefs/heads/main"'}\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
  }
  const seen = () => readFileSync(path.join(bin, "seen"), "utf8").split("extraHeader").length - 1;
  const minting = (tokens: string[]) => {
    let n = 0;
    return fakeGitHub({
      "POST /app/installations/1/access_tokens": () => [201, { token: tokens[n++], expires_at: new Date(Date.now() + 3_600_000).toISOString() }],
    });
  };
  const reach = { app, installationId: 1, repo: "afk" };

  it("knows GitHub hiding the repo from what it refused of a push", () => {
    expect(refusedRepo({ stderr: "remote: Repository not found.\nfatal: repository 'https://github.com/laurence79/afk.git/' not found" })).toBe(true);
    expect(refusedRepo({ stderr: "! [rejected] main -> main (non-fast-forward)" })).toBe(false);
  });

  it("mints a fresh token for that repo alone where git refuses the one it has, and keeps it for the next call", async () => {
    fakeGit(["ghs_bad"]);
    const { doFetch, calls } = minting(["ghs_good"]);
    const held = { token: "ghs_bad" };
    const got = await gitWithFreshTokens(reach, held, doFetch, ["ls-remote", "https://github.com/laurence79/afk.git"], bin);
    expect(got.stdout).toContain("refs/heads/main");
    expect(held.token).toBe("ghs_good");
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([["POST", "/app/installations/1/access_tokens", { repositories: ["afk"] }]]);
    // The next call starts from the fresh token, minting nothing.
    await gitWithFreshTokens(reach, held, doFetch, ["fetch", "https://github.com/laurence79/afk.git"], bin);
    expect(calls).toHaveLength(1);
    expect(seen()).toBe(3);
  });

  it("gives up after its retries, saying how many fresh tokens were refused", async () => {
    fakeGit(["ghs_bad", "ghs_bad2", "ghs_bad3"]);
    const { doFetch, calls } = minting(["ghs_bad2", "ghs_bad3"]);
    const err = await gitWithFreshTokens(reach, { token: "ghs_bad" }, doFetch, ["ls-remote", "https://github.com/laurence79/afk.git"], bin).catch((e) => e);
    expect(String(err.stderr)).toMatch(/Repository not found[\s\S]*GitHub refused 2 fresh tokens after it too/);
    expect(calls).toHaveLength(2);
    expect(seen()).toBe(3);
  });

  it("never retries a push GitHub refused for what it carried", async () => {
    fakeGit([], true);
    const { doFetch, calls } = minting(["ghs_other"]);
    const err = await gitWithFreshTokens(reach, { token: "ghs_good" }, doFetch, ["push", "https://github.com/laurence79/afk.git", "abc:refs/heads/main"], bin).catch((e) => e);
    expect(String(err.stderr)).toContain("non-fast-forward");
    expect(calls).toHaveLength(0);
    expect(seen()).toBe(1);
  });
});

describe("cloneAsApp (AFK-2672)", () => {
  let bin: string;
  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "afk-fake-git-"));
    forgetInstallations();
  });
  afterEach(() => {
    rmSync(bin, { recursive: true, force: true });
    forgetInstallations();
  });

  const github = () =>
    fakeGitHub({
      "GET /app/installations": () => [200, [{ id: 7, account: { login: "acme" }, repository_selection: "selected" }]],
      "POST /app/installations/7/access_tokens": () => [201, { token: "ghs_clonesecret", expires_at: new Date(Date.now() + 3_600_000).toISOString() }],
      "GET /installation/repositories": () => [200, { repositories: [{ name: "private-api" }] }],
    });

  /** A stand-in git that records each call's argv and environment, and makes the clone's directory. */
  function fakeGit(): string {
    const log = path.join(bin, "log");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
echo "ARGV $*" >> "${log}"
env >> "${log}"
[ -n "$GIT_CONFIG_VALUE_0" ] && cat "$GIT_CONFIG_VALUE_0" > "${log}.config"
for a; do last="$a"; done
case " $* " in *" clone "*) mkdir -p "$last/.git";; esac
`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    return log;
  }

  async function withFakeGit<T>(run: () => Promise<T>): Promise<T> {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("GIT_CONFIG_")) delete process.env[k];
    process.env.PATH = `${bin}:${saved.PATH}`;
    try {
      return await run();
    } finally {
      process.env = saved;
    }
  }

  it("clones a repo an installation reaches as the App, with the token only in the header file, and origin as given", async () => {
    const log = fakeGit();
    const into = path.join(bin, "work", "private-api");
    mkdirSync(path.dirname(into));
    const { doFetch, calls } = github();
    const cloned = await withFakeGit(() => cloneAsApp("git@github.com:acme/private-api.git", into, { app, doFetch, owners: ["acme"], installationIds: [7] }));
    expect(cloned).toBe(true);
    const seen = readFileSync(log, "utf8");
    const basic = Buffer.from("x-access-token:ghs_clonesecret").toString("base64");
    expect(seen).not.toContain("ghs_clonesecret");
    expect(seen).not.toContain(basic);
    const argv = seen.split("\n").filter((l) => l.startsWith("ARGV "));
    expect(argv).toEqual([
      `ARGV -c credential.helper= clone --quiet https://github.com/acme/private-api.git ${into}`,
      "ARGV remote set-url origin git@github.com:acme/private-api.git",
    ]);
    expect(readFileSync(`${log}.config`, "utf8")).toContain(`extraHeader = Authorization: Basic ${basic}`);
    // The token is minted for the one repo it clones.
    expect(calls.find((c) => c.url === "/app/installations/7/access_tokens" && c.body)?.body).toEqual({ repositories: ["private-api"] });
  });

  it("leaves a repo no installation reaches, another host, and a board with no App to the plain clone", async () => {
    const log = fakeGit();
    const into = path.join(bin, "work", "x");
    const { doFetch } = github();
    await withFakeGit(async () => {
      expect(await cloneAsApp("https://github.com/acme/other", into, { app, doFetch, owners: ["acme"], installationIds: [7] })).toBe(false);
      expect(await cloneAsApp("https://github.com/globex/private-api", into, { app, doFetch, owners: ["acme"], installationIds: [7] })).toBe(false);
      expect(await cloneAsApp("https://gitlab.com/acme/private-api", into, { app, doFetch, owners: ["acme"], installationIds: [7] })).toBe(false);
      expect(await cloneAsApp("https://github.com/acme/private-api", into, { app: null, doFetch, owners: ["acme"], installationIds: [7] })).toBe(false);
    });
    expect(existsSync(log)).toBe(false);
  });

  it("clones only through an installation the importing product's client holds (AFK-9812)", async () => {
    const log = fakeGit();
    const into = path.join(bin, "work", "held");
    const { doFetch } = github();
    await withFakeGit(async () => {
      expect(await cloneAsApp("https://github.com/acme/private-api", into, { app, doFetch, owners: ["acme"], installationIds: [] })).toBe(false);
      expect(await cloneAsApp("https://github.com/acme/private-api", into, { app, doFetch, owners: ["acme"], installationIds: [8] })).toBe(false);
    });
    expect(existsSync(log)).toBe(false);
  });

  it("names the App and the owner to install it on, and the client's Connections, where a GitHub clone failed", async () => {
    expect(await appCloneRefusal("git@github.com:globex/private-api.git", { app, clientName: "Acme" })).toBe(
      "afk could not clone globex/private-api without a credential, and its GitHub App afk-test doesn't reach it: install afk-test on globex (https://github.com/apps/afk-test/installations/new) with access to private-api from Acme's Settings › Connections, then add the repo again",
    );
    expect(await appCloneRefusal("https://github.com/globex/private-api", { app: null, clientName: "Acme" })).toBe(
      "afk could not clone globex/private-api without a credential, and has no GitHub App to clone it with: an Admin at All clients makes one in Settings › Apps and integrations. Then Acme's Settings › Connections installs it on globex with access to private-api, and you add the repo again",
    );
    expect(await appCloneRefusal("https://gitlab.com/globex/private-api", { app, clientName: "Acme" })).toBeNull();
  });
});

describe("reads past GitHub's first pages (AFK-8984)", () => {
  /** A GitHub that pages every list at its per_page, 100 at most, with these many of each. */
  function pagedGitHub(n: { installs: number; repos: number; reviews: number; comments: number }) {
    const pageOf = <T>(items: T[], url: URL) => {
      const per = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
      const at = Number(url.searchParams.get("page") ?? 1);
      return items.slice((at - 1) * per, at * per);
    };
    const installs = Array.from({ length: n.installs }, (_, i) => ({ id: i + 1, account: { login: i === n.installs - 1 ? "laurence79" : `other${i}` }, repository_selection: "selected" }));
    const repos = Array.from({ length: n.repos }, (_, i) => ({ name: i === n.repos - 1 ? "afk" : `r${i}` }));
    const reviews = Array.from({ length: n.reviews }, (_, i) => ({ id: i, user: { login: "dana" }, state: "COMMENTED", body: `r${i}`, html_url: "u" }));
    const comments = Array.from({ length: n.comments }, (_, i) => ({ pull_request_review_id: 1, user: { login: "dana" }, path: "a.ts", line: 1, body: `c${i}`, html_url: "u" }));
    return (async (input: string) => {
      const url = new URL(String(input));
      const p = url.pathname;
      const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
      if (p === "/app/installations") return ok(pageOf(installs, url));
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(p)) return ok({ token: "ghs_x", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      if (p === "/installation/repositories") return ok({ repositories: pageOf(repos, url) });
      if (p.endsWith("/pulls/7/reviews")) return ok(pageOf(reviews, url));
      if (p.endsWith("/pulls/7/comments")) return ok(pageOf(comments, url));
      return ok({ message: "Not Found" }, 404);
    }) as unknown as Fetch;
  }

  afterEach(() => forgetInstallations());
  afterAll(() => rmSync(process.env.AFK_SECRETS_DIR!, { recursive: true, force: true }));

  it("lists every installation and every repo, past one page of installations and 50 pages of repos", async () => {
    forgetInstallations();
    const doFetch = pagedGitHub({ installs: 150, repos: 5_050, reviews: 0, comments: 0 });
    const [ours] = await installations({ app, doFetch, fresh: true, owners: ["laurence79"] });
    expect(ours.id).toBe(150);
    expect(ours.repos).toHaveLength(5_050);
    expect(ours.repos.at(-1)).toBe("afk");
  });

  it("reads a pull request's every review and review comment, past 20 pages and one", async () => {
    forgetInstallations();
    const doFetch = pagedGitHub({ installs: 1, repos: 1, reviews: 2_050, comments: 150 });
    await writeApp(app);
    await installations({ app, doFetch, fresh: true, owners: ["laurence79"] });
    const host = await recordHost({ localPath: "/nowhere" }, { owner: "laurence79", repo: "afk", installationId: 1 }, "/nowhere", doFetch);
    const reviews = await host.reviews(7);
    expect(reviews).toHaveLength(2_050);
    expect(reviews.at(-1)!.body).toBe("r2049");
    const comments = await host.reviewComments(7);
    expect(comments).toHaveLength(150);
    expect(comments.at(-1)!.body).toBe("c149");
  });
});
