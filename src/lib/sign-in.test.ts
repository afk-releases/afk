import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ID_TOKEN_HEADER } from "./id-token";
import { log } from "./log";
import { BOOT_PATH, CELL_HEADER, JOIN_CODE_HEADER, configuredUser, crossSiteRefusal, displayNameOf, DOOR_HEADER, DOOR_PERSON_HEADER, driverReaches, fromAnotherSite, hashToken, hubSidePortOpens, isLoopbackAddress, namesProofSession, nearestHop, ownerOf, PERSON_HEADER, personOf, tailnetHost, whoIs, type Lookups } from "./sign-in";
import { cwdStub, tmpdirSeen } from "./child-cwd.fixture";
import { API_ROUTES, decide, PAGES, PERSON_ONLY_ROUTES, type Lookups as ManifestLookups } from "./route-manifest";
import type { Sight } from "./sight";
import { PRESSED_BY_HEADER } from "./proof-session";
import { POST as answerPress } from "@/app/api/products/[id]/sittings/answer/route";
import { POST as endPress } from "@/app/api/products/[id]/sittings/end/route";
import { POST as feedbackPress } from "@/app/api/products/[id]/sittings/feedback/route";
import { POST as finishPress } from "@/app/api/products/[id]/sittings/finish/route";
import { POST as messagePress } from "@/app/api/products/[id]/sittings/message/route";
import { POST as placePress } from "@/app/api/products/[id]/sittings/place/route";

const USER = "avery@github";
const TOKEN = "runner-token";

/** The Mac's one person (AFK-1036). */
const ME = { id: "p-me", name: "Avery Quinn" };

const lookups: Lookups = {
  user: async () => USER,
  macPerson: async () => ME,
  runner: (hash) => (hash === hashToken(TOKEN) ? "s1" : null),
  // A runner's own route: a session's token reaches nothing else (AFK-639).
  request: { method: "POST", path: "/api/runner/s1/hello" },
};

function req(headers: Record<string, string>) {
  return new Headers(headers);
}

/**
 * What Settings' cards call (AFK-7249): the cards are what only Settings
 * renders, its three levels and every tab of each, and every component
 * imported by Settings alone; each /api/ path a card names, its
 * interpolated segments as `x`, with the manifest's route that serves it.
 */
function settingsCardCalls() {
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? sources(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [path.join(dir, e.name)] : [],
    );
  const text = new Map([...sources("src/components"), ...sources("src/app")].map((f) => [f, readFileSync(f, "utf8")]));
  const component = (name: string) => `src/components/${name}.tsx`;
  const importsOf = (f: string) => [...text.get(f)!.matchAll(/from "(?:\.\/|@\/components\/)([\w-]+)"/g)].map((m) => component(m[1])).filter((c) => text.has(c));
  const importers = new Map<string, Set<string>>();
  for (const f of text.keys()) for (const c of importsOf(f)) importers.set(c, (importers.get(c) ?? new Set()).add(f));
  const cards = new Set(["AllClientsSettings", "ClientSettings", "ProductSettings"].map(component));
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of [...cards]) for (const c of importsOf(f)) if (!cards.has(c) && [...importers.get(c)!].every((i) => cards.has(i))) grew = cards.add(c).size > 0;
  }
  // A bare prefix a card tests (`/api/products/`) calls nothing.
  const calls = new Set(
    [...cards].flatMap((f) => [...text.get(f)!.matchAll(/[`"'](\/api\/[^`"'?#\s]*)/g)].map((m) => m[1]))
      .filter((p) => !p.endsWith("/"))
      .map((p) => p.replace(/\/(\$\{[^}]*\}|<[^>]+>)/g, "/x").replace(/\$\{[^}]*\}/g, "")),
  );
  const pattern = (route: string) => new RegExp(`^${route.replace(/\[\[\.\.\.[^\]]+\]\]/g, ".*").replace(/\[[^\]]+\]/g, "[^/]+")}$`);
  const routes = [...calls].map((p) => [p, Object.keys(API_ROUTES).find((r) => pattern(r).test(p))] as const);
  return { cards, calls, routes };
}

/**
 * The API routes that reach a forge (AFK-9140): each route file that pushes
 * a product's repos, writes a repo's push, lander or public setting
 * (AFK-9217), or reads or writes afk's git hosts, its GitHub Apps, a
 * client's or product's GitHub connection or a deploy key's host key
 * (AFK-9811), by what it calls or imports.
 */
function forgeRoutes() {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name === "route.ts" ? [path.join(dir, e.name)] : []));
  const FORGE = /\b(pushRepo|updateProductRepo)\b|from "@\/lib\/(git-of-record|git-hosts|connections\/github[\w-]*|connections\/deploy-key)"/;
  return files("src/app/api")
    .filter((f) => FORGE.test(readFileSync(f, "utf8")))
    .map((f) => `/${path.dirname(f).replace(/^src\/app\//, "")}`);
}

describe("whoIs", () => {
  it("lets afk's user in through Serve", async () => {
    const v = await whoIs(req({ "tailscale-user-login": "Avery@GitHub", "x-forwarded-for": "100.64.0.7" }), null, lookups);
    expect(v).toEqual({ ok: true, who: { kind: "person", person: ME, via: "tailnet" } });
  });

  it("refuses another tailnet user, even from loopback", async () => {
    for (const xff of ["100.64.0.9", "127.0.0.1"]) {
      const v = await whoIs(req({ "tailscale-user-login": "someone@example.com", "x-forwarded-for": xff }), null, lookups);
      expect(v.ok).toBe(false);
    }
  });

  it("takes a tailnet login only on Serve's hop, so one sent to loopback is loopback (AFK-2407)", async () => {
    const loopback = { ok: true, who: { kind: "person", person: ME, via: "loopback" } };
    expect(await whoIs(req({ "tailscale-user-login": USER, "x-forwarded-for": "127.0.0.1" }), null, lookups)).toEqual(loopback);
    expect(await whoIs(req({ "tailscale-user-login": USER }), "::1", lookups)).toEqual(loopback);
    // Neither Serve's hop nor loopback: no one at all.
    expect((await whoIs(req({ "tailscale-user-login": USER }), null, lookups)).ok).toBe(false);
  });

  it("refuses every tailnet person when the user is unknown", async () => {
    const v = await whoIs(req({ "tailscale-user-login": USER, "x-forwarded-for": "100.64.0.7" }), null, { ...lookups, user: async () => null });
    expect(v.ok).toBe(false);
  });

  it("trusts loopback, from the forwarded hop or the socket", async () => {
    // Loopback is the Mac's one person (AFK-1036).
    const me = { ok: true, who: { kind: "person", person: ME, via: "loopback" } };
    expect(await whoIs(req({ "x-forwarded-for": "127.0.0.1" }), null, lookups)).toEqual(me);
    expect(await whoIs(req({}), "::1", lookups)).toEqual(me);
    expect(await whoIs(req({}), "::ffff:127.0.0.1", lookups)).toEqual(me);
    // Where afk can't name its person (a script, a test), loopback is only that.
    expect(await whoIs(req({}), "::1", { ...lookups, macPerson: undefined })).toEqual({ ok: true, who: { kind: "loopback" } });
  });

  it("refuses a request with no identity that is not from this Mac", async () => {
    // A tagged device through Serve: a tailnet address, no login.
    expect((await whoIs(req({ "x-forwarded-for": "100.64.0.9" }), null, lookups)).ok).toBe(false);
    // A forged loopback hop ahead of the real one is not the nearest.
    expect((await whoIs(req({ "x-forwarded-for": "127.0.0.1, 100.64.0.9" }), null, lookups)).ok).toBe(false);
  });

  it("lets a runner in by its token, and refuses any other", async () => {
    const off = { "x-forwarded-for": "10.42.0.5" };
    expect(await whoIs(req({ ...off, authorization: `Bearer ${TOKEN}` }), null, lookups)).toEqual({
      ok: true,
      who: { kind: "runner", sessionId: "s1" },
    });
    expect((await whoIs(req({ ...off, authorization: "Bearer guess" }), null, lookups)).ok).toBe(false);
  });
});

/** A replay's fixture settings, and the reads they're taken from, which a ref lifts as Proof session's (AFK-13307). */
const FIXTURE_SETTINGS_LIFTED = [
  "PUT /api/pools",
  "GET /api/settings/models",
  "PATCH /api/settings/models",
  "GET /api/todos/[id]/account",
  "PATCH /api/todos/[id]/account",
  "GET /api/todos/[id]/tools",
  "PATCH /api/todos/[id]/tools",
  "POST /api/accounts/[id]/check",
];

/** A fixture product's uses of its client's connections, and the read they are picked from, which a ref lifts as Proof session's (AFK-13709). */
const FIXTURE_CONNECTIONS_LIFTED = [
  "GET /api/products/[id]/connections",
  "POST /api/products/[id]/connections",
  "PATCH /api/products/[id]/connections/[connectionId]",
  "DELETE /api/products/[id]/connections/[connectionId]",
  // What the steps' own presses recorded (AFK-13874), read back under their ref alone.
  "GET /api/proof-session/records",
];

describe("whoIs, on a hub behind its front door", () => {
  const ADA = { issuer: "https://idp.example", subject: "ada-sub", name: "Ada", email: "ada@example.com", groups: [] };
  const hub: Lookups = {
    ...lookups,
    door: true,
    idToken: async (t) => (t === "good" ? { ok: true, signedIn: ADA } : { ok: false, reason: "the ID token's signature is not the issuer's" }),
    signIn: async (s) => ({ id: s.subject === "ada-sub" ? "p-ada" : "p-other", name: s.name }),
    mac: (t) => (t === "afkmac.ok" ? "m1" : null),
    runnerInCell: (sessionId, cellToken) => sessionId === "s1" && cellToken === "afkcell.c1",
  };

  it("lets in whoever the ID token the door forwarded names, once verified (AFK-1036)", async () => {
    const v = await whoIs(req({ [DOOR_HEADER]: "people", [ID_TOKEN_HEADER]: "good" }), null, hub);
    expect(v).toEqual({ ok: true, who: { kind: "person", person: { id: "p-ada", name: "Ada" }, via: "door", identity: ADA } });
  });

  it("never takes a name header for a person: with no token, or a forged one, nobody is let in", async () => {
    expect((await whoIs(req({ [DOOR_HEADER]: "people" }), null, hub)).ok).toBe(false);
    expect((await whoIs(req({ [DOOR_HEADER]: "people", [DOOR_PERSON_HEADER]: "avery@example.com" }), null, hub)).ok).toBe(false);
    const forged = await whoIs(req({ [DOOR_HEADER]: "people", [ID_TOKEN_HEADER]: "forged", [DOOR_PERSON_HEADER]: "avery@example.com" }), null, hub);
    expect(forged).toEqual({ ok: false, reason: "the ID token's signature is not the issuer's" });
    // A good token with a name header beside it is still the token's person.
    const both = await whoIs(req({ [DOOR_HEADER]: "people", [ID_TOKEN_HEADER]: "good", [DOOR_PERSON_HEADER]: "avery@example.com" }), null, hub);
    expect(both.ok && both.who.kind === "person" && both.who.person.id).toBe("p-ada");
  });

  // The local sample over a tailnet (AFK-8589): Tailscale Serve sends its
  // identity headers and a tailnet X-Forwarded-For with every request, and
  // only the ID token the door forwarded says who it is.
  it("ignores Tailscale Serve's identity headers: the door's ID token alone names a person, and with none nobody is let in", async () => {
    const serve = { "tailscale-user-login": USER, "tailscale-user-name": "Avery Quinn", "tailscale-user-profile-pic": "https://example.com/a.png", "x-forwarded-for": "100.64.0.7", "x-forwarded-host": "mac.tail1234.ts.net" };
    const asked: string[] = [];
    const watched: Lookups = { ...hub, user: async () => (asked.push("user"), USER), macPerson: async () => (asked.push("macPerson"), ME) };
    const both = await whoIs(req({ [DOOR_HEADER]: "people", [ID_TOKEN_HEADER]: "good", ...serve }), null, watched);
    expect(both).toEqual({ ok: true, who: { kind: "person", person: { id: "p-ada", name: "Ada" }, via: "door", identity: ADA } });
    expect((await whoIs(req({ [DOOR_HEADER]: "people", ...serve }), null, watched)).ok).toBe(false);
    expect((await whoIs(req(serve), null, watched)).ok).toBe(false);
    expect((await whoIs(req({ [DOOR_HEADER]: "designs", ...serve }), null, watched)).ok).toBe(false);
    expect(asked).toEqual([]);
  });

  it("lets an environment's driver in on the people route, as a machine, only where it takes one (AFK-1367)", async () => {
    const driving = { ...hub, driver: (t: string) => (t === "afkenv1.good" ? { host: "integration-fixture.example.com", proof: false } : null), request: { method: "POST", path: "/api/todos" } };
    const people = { [DOOR_HEADER]: "people" };
    expect(await whoIs(req({ ...people, authorization: "Bearer afkenv1.good" }), null, driving)).toEqual({ ok: true, who: { kind: "driver", host: "integration-fixture.example.com" } });
    expect(await whoIs(req({ ...people, authorization: "Bearer afkenv1.forged" }), null, driving)).toMatchObject({ ok: false, reason: expect.stringMatching(/not this environment's/) });
    // A board that takes no driver refuses one, rather than reading it as anything else.
    expect(await whoIs(req({ ...people, authorization: "Bearer afkenv1.good", [ID_TOKEN_HEADER]: "good" }), null, { ...hub, request: driving.request })).toMatchObject({ ok: false, reason: expect.stringMatching(/takes no environment's driver/) });
    // Never on the machines route, and never a machine's own route or the git remote.
    expect((await whoIs(req({ [DOOR_HEADER]: "machines", authorization: "Bearer afkenv1.good" }), null, driving)).ok).toBe(false);
    for (const path of ["/api/runner/s1/hello", "/api/cells/agent/poll", "/api/cells/join", "/api/macs/jobs", "/api/mcp", "/runner/s1/pty/x", "/git/fixture/web.git/info/refs"]) {
      expect([path, (await whoIs(req({ ...people, authorization: "Bearer afkenv1.good" }), null, { ...driving, request: { method: "GET", path } })).ok]).toEqual([path, false]);
    }
    expect(personOf({ kind: "driver", host: "integration-fixture.example.com" })).toBe("driver:integration-fixture.example.com");
  });

  describe("a staging hub's driver route (AFK-6584)", () => {
    const staging = {
      ...hub,
      staging: true,
      driver: (t: string) => (t === "afkenv1.good" ? { host: "stg.example.test", proof: false } : t === "afkenv1.proof" ? { host: "stg.example.test", proof: true } : t === "afkenv1.steps" ? { host: "stg.example.test", proof: false, steps: true } : null),
      request: { method: "GET", path: "/p/afk/todos" },
    };
    const driverDoor = { [DOOR_HEADER]: "driver" };

    it("lets the deliverer's replay in as a machine, by its driver token alone", async () => {
      expect(await whoIs(req({ ...driverDoor, authorization: "Bearer afkenv1.good" }), null, staging)).toEqual({ ok: true, who: { kind: "driver", host: "stg.example.test" } });
    });

    it("refuses a bad, expired or wrong-host token there, never reading the request as a person's", async () => {
      // A forged, expired or another host's token: the driver lookup answers null for each.
      for (const token of ["afkenv1.forged", "afkenv1.expired", "afkenv1.other-host"]) {
        const v = await whoIs(req({ ...driverDoor, authorization: `Bearer ${token}`, [ID_TOKEN_HEADER]: "good" }), null, staging);
        expect([token, v]).toEqual([token, { ok: false, reason: "that driver token is not this environment's, or has expired" }]);
      }
      // No token, or anything but a driver's, with a person's good ID token beside it: still refused.
      for (const authorization of [undefined, "Bearer afkses1.s1", "Bearer good"]) {
        const v = await whoIs(req({ ...driverDoor, ...(authorization ? { authorization } : {}), [ID_TOKEN_HEADER]: "good" }), null, staging);
        expect([authorization, v]).toEqual([authorization, { ok: false, reason: "the driver route takes a driver token and nothing else" }]);
      }
      // A board that takes no driver refuses one there too.
      expect(await whoIs(req({ ...driverDoor, authorization: "Bearer afkenv1.good" }), null, { ...hub, request: staging.request })).toMatchObject({ ok: false, reason: "this AFK takes no environment's driver" });
    });

    it("reaches no Settings, people, credentials or kill switch on a staging hub, nor a machine's routes", async () => {
      const refused = [
        "/settings",
        "/settings/all",
        "/c/acme/settings",
        "/p/afk/settings/client",
        "/api/settings/models",
        "/api/held-settings/h1",
        "/api/people",
        "/api/people/grants/g1",
        "/api/kill-switch",
        "/api/products/p1/credentials",
        "/api/products/p1/credentials/c1",
        "/api/clients/c1/credentials",
        "/api/clients/c1/delivery-secrets",
        "/api/accounts",
        "/api/accounts/shares",
        "/api/accounts/roles-anywhere-ca",
        "/api/accounts/holds",
        "/api/pools",
        "/api/products/p1/connections",
        "/api/clients/c1/connections/github",
        "/api/clients/c1/grants",
        "/api/products/p1/egress",
        // What a proof's steps pressed (AFK-13874): only steps carrying that ref read it back.
        "/api/proof-session/records",
        "/api/runner/s1/hello",
        "/api/mcp",
        "/git/afk/afk.git/info/refs",
      ];
      for (const path of refused) {
        const v = await whoIs(req({ ...driverDoor, authorization: "Bearer afkenv1.good" }), null, { ...staging, request: { method: "GET", path } });
        expect([path, v.ok]).toEqual([path, false]);
      }
      // What a replay drives stays open: the board's pages and its API.
      for (const path of ["/", "/p/afk/todos", "/p/afk/settings-like", "/api/products/p1/todos", "/api/live", "/sessions/s1"]) {
        expect([path, driverReaches(path, true)]).toEqual([path, true]);
      }
      // Every route the manifest names under Settings' nouns, a route added later included.
      const SETTINGS_NOUNS = /setting|account|pool|credential|connection|secret|grant|people|kill-switch|egress|\/tools$|spend-ceiling|siem|metrics-export|retention/;
      const concrete = (route: string) => route.replace(/\[\[\.\.\.[^\]]+\]\]/g, "x").replace(/\[[^\]]+\]/g, "x");
      const named = [...Object.keys(API_ROUTES), ...Object.keys(PAGES)].filter((r) => SETTINGS_NOUNS.test(r));
      expect(named.length).toBeGreaterThan(30);
      expect(named.filter((r) => driverReaches(concrete(r), true))).toEqual([]);
      // A pinned copy's driver, on a board that is no staging hub, keeps Settings as its sight lets it (AFK-4347).
      expect(driverReaches("/p/afk/settings/client")).toBe(true);
      expect(driverReaches("/api/products/p1/credentials")).toBe(true);
    });

    it("reaches no route a Settings card calls on a staging hub, by any method, but the board's own reads (AFK-7249)", () => {
      const { cards, routes } = settingsCardCalls();
      expect([...cards].map((f) => path.basename(f, ".tsx"))).toEqual(expect.arrayContaining(["AppsAndIntegrationsCard", "DocPurgeCard", "PeopleCards", "CredentialDialog"]));
      // A card's call the manifest doesn't serve is a card out of step with its route.
      expect(routes.filter(([, r]) => !r).map(([p]) => p)).toEqual([]);
      expect(routes.length).toBeGreaterThan(40);
      // What a card calls that the board reads elsewhere, or that answers anyone with public metadata alone.
      const OPEN: Record<string, string> = {
        "/api/clients/[id]": "the client the board shows, its Admin writes held by a Member's sight",
        "/api/products/[id]": "the product the board shows, its Admin writes held by a Member's sight",
        "/api/issuer": "afk's issuer URL, public to anyone, as its OpenID documents are",
      };
      const reached = [...new Set(routes.map(([, r]) => r!))].flatMap((r) =>
        Object.keys(API_ROUTES[r]).filter((m) => driverReaches(r.replace(/\[[^\]]+\]/g, "x"), true, m)).map((m) => `${m} ${r}`),
      );
      expect(reached.filter((line) => !(line.split(" ")[1] in OPEN))).toEqual([]);
      expect(Object.keys(OPEN).filter((r) => !reached.some((line) => line.endsWith(` ${r}`)))).toEqual([]);
      // The routes AFK-7249 found missing, each named.
      for (const p of ["/api/vercel/integration", "/api/vercel/callback", "/api/doc-purge", "/api/moved-files", "/api/git-of-record/hosts/x/pin", "/api/provider-groups", "/api/sign-in-lock", "/api/revive-hold", "/api/approvals-needed"]) {
        for (const m of ["GET", "POST"]) expect([m, p, driverReaches(p, true, m)]).toEqual([m, p, false]);
      }
    });

    describe("a proof's read-only driver (AFK-6794)", () => {
      const as = (method: string, path: string) => whoIs(req({ ...driverDoor, authorization: "Bearer afkenv1.proof" }), null, { ...staging, request: { method, path } });

      it("is let in as a machine marked a proof's, by its token alone", async () => {
        expect(await as("GET", "/p/afk/todos")).toEqual({ ok: true, who: { kind: "driver", host: "stg.example.test", proof: true } });
        expect(personOf({ kind: "driver", host: "stg.example.test", proof: true })).toBe("driver:stg.example.test");
      });

      it("reads the board's pages and API, and is refused every write, with why", async () => {
        for (const path of ["/", "/p/afk/todos", "/api/todos/t1", "/api/sessions/s1", "/api/inbox/history", "/api/docs/d1", "/sessions/s1"]) {
          for (const method of ["GET", "HEAD"]) expect([method, path, (await as(method, path)).ok]).toEqual([method, path, true]);
        }
        for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
          for (const path of ["/api/todos", "/api/questions/q1/answer", "/api/sessions/s1/message", "/api/inbox/seen"]) {
            const v = await as(method, path);
            expect([method, path, v]).toEqual([method, path, { ok: false, reason: expect.stringMatching(/^a proof's driver reads alone/) }]);
          }
        }
        // The replay's driver keeps its writes: a replay drives the board.
        expect(driverReaches("/api/todos", true, "POST")).toBe(true);
        expect(driverReaches("/api/todos", true, "POST", true)).toBe(false);
      });

      it("reads the named accounts, pools and connections routes alone, each by GET, and nothing else behind Settings", async () => {
        const reads = ["/api/accounts", "/api/accounts/holds", "/api/accounts/shares", "/api/accounts/check", "/api/accounts/roles-anywhere-ca", "/api/pools", "/api/products/p1/connections"];
        for (const path of reads) {
          expect([path, (await as("GET", path)).ok]).toEqual([path, true]);
          expect([path, (await as("POST", path)).ok]).toEqual([path, false]);
          // The replay's driver reaches none of them: its reach is unchanged.
          expect([path, driverReaches(path, true)]).toEqual([path, false]);
        }
        const refused = [
          "/api/accounts/a1",
          "/api/accounts/a1/check",
          "/api/accounts/a1/holder",
          "/api/accounts/holds/x",
          "/api/connections/github/callback",
          "/api/connections/github-app/callback",
          "/api/connections",
          "/api/products/p1/connections/c1",
          "/api/products/p1/connections/github",
          "/api/clients/c1/connections/github",
          "/api/products/p1/credentials",
          "/api/clients/c1/delivery-secrets",
          "/api/people",
          "/api/clients/c1/grants",
          "/api/products/p1/egress",
          "/api/products/p1/tools",
          "/api/proof-session/records",
          "/settings",
          "/p/afk/settings/client",
          "/api/kill-switch",
          "/api/siem-export",
          "/api/metrics-export",
          "/api/runner/s1/hello",
          "/api/mcp",
          "/git/afk/afk.git/info/refs",
        ];
        for (const path of refused) expect([path, (await as("GET", path)).ok]).toEqual([path, false]);
        // Every route the manifest names under Settings' nouns, but the named list.
        const SETTINGS_NOUNS = /setting|account|pool|credential|connection|secret|grant|people|kill-switch|egress|\/tools$|spend-ceiling|siem|metrics-export|retention/;
        const concrete = (route: string) => route.replace(/\[\[\.\.\.[^\]]+\]\]/g, "x").replace(/\[[^\]]+\]/g, "x");
        const named = [...Object.keys(API_ROUTES), ...Object.keys(PAGES)].filter((r) => SETTINGS_NOUNS.test(r)).map(concrete);
        expect(named.filter((r) => driverReaches(r, true, "GET", true)).sort()).toEqual(
          ["/api/accounts", "/api/accounts/check", "/api/accounts/holds", "/api/accounts/roles-anywhere-ca", "/api/accounts/shares", "/api/pools", "/api/products/x/connections"].filter((r) => named.includes(r)),
        );
      });

      it("reads alone off a staging hub too", () => {
        expect(driverReaches("/api/todos", false, "GET", true)).toBe(true);
        expect(driverReaches("/api/todos", false, "POST", true)).toBe(false);
        // Off a staging hub the named list widens nothing: a Member's sight holds Settings there.
        expect(driverReaches("/api/runner/s1/hello", false, "GET", true)).toBe(false);
      });
    });

    describe("a proof's steps (AFK-7224)", () => {
      const as = (method: string, path: string) => whoIs(req({ ...driverDoor, authorization: "Bearer afkenv1.steps" }), null, { ...staging, request: { method, path } });
      const steps = (path: string, method = "GET", onStaging = true) => driverReaches(path, onStaging, method, false, true);
      const concrete = (route: string) => route.replace(/\[\[\.\.\.[^\]]+\]\]/g, "x").replace(/\[[^\]]+\]/g, "x");
      const WRITES = ["POST", "PUT", "PATCH", "DELETE"];

      it("is let in as a machine marked a proof's steps, by its token alone", async () => {
        expect(await as("POST", "/api/todos")).toEqual({ ok: true, who: { kind: "driver", host: "stg.example.test", steps: true } });
        expect(personOf({ kind: "driver", host: "stg.example.test", steps: true })).toBe("driver:steps:stg.example.test");
        expect(personOf({ kind: "driver", host: "stg.example.test", proof: true })).toBe("driver:stg.example.test");
      });

      it("takes a proof's steps on the board's pages and API, a client's and a product's Settings included", async () => {
        const taken: [string, string][] = [
          ["GET", "/p/afk/activity"],
          ["GET", "/sessions/s1"],
          ["GET", "/p/afk/spend"],
          ["GET", "/c/acme/settings"],
          ["GET", "/p/afk/settings/client"],
          ["PATCH", "/api/products/p1/roles"],
          ["POST", "/api/todos"],
          ["PATCH", "/api/products/p1"],
          ["POST", "/api/sessions/s1/end"],
          ["GET", "/api/accounts"],
          ["GET", "/api/accounts/holds"],
          ["GET", "/api/pools"],
        ];
        for (const [method, path] of taken) expect([method, path, (await as(method, path)).ok]).toEqual([method, path, true]);
      });

      it("is refused every answer to an Inbox item, a message to a session, and each other route the Security standard keeps from it, with why", async () => {
        const refused: [string, string][] = [
          // Answers to Inbox items, their read marks, and a person's message to a session.
          ["POST", "/api/questions/q1/answer"],
          ["POST", "/api/sessions/s1/answer"],
          ["POST", "/api/sessions/s1/permission"],
          ["POST", "/api/sessions/s1/override"],
          ["POST", "/api/sessions/s1/let-go"],
          ["POST", "/api/sessions/s1/message"],
          ["POST", "/api/products/p1/sittings/answer"],
          ["POST", "/api/products/p1/amendments/a1"],
          ["POST", "/api/products/p1/journeys/J-1/accept"],
          ["POST", "/api/products/p1/stills/s1/accept"],
          ["POST", "/api/products/p1/deliveries/d1/override"],
          ["POST", "/api/todos/t1/hand-back"],
          ["POST", "/api/todos/t1/tick"],
          ["POST", "/api/by-eye/b1/accept"],
          ["POST", "/api/inbox/seen"],
          // People and invitations, and sign-in.
          ["GET", "/api/people"],
          ["POST", "/api/people/grants"],
          ["POST", "/api/provider-groups"],
          ["PUT", "/api/clients/c1/grants"],
          ["GET", "/api/auth/sign-in"],
          ["POST", "/api/sign-in-lock"],
          ["GET", "/link"],
          // Egress, Connections, git hosts, credentials and keys.
          ["PUT", "/api/products/p1/egress"],
          ["GET", "/api/products/p1/connections"],
          ["GET", "/api/proof-session/records"],
          ["POST", "/api/clients/c1/connections/github"],
          ["GET", "/api/connections/github/callback"],
          ["GET", "/api/connections/github-app/callback"],
          ["POST", "/api/git-of-record/hosts"],
          ["POST", "/api/clients/c1/credentials"],
          ["GET", "/api/clients/c1/delivery-secrets"],
          ["POST", "/api/accounts"],
          ["PUT", "/api/accounts/a1/holder"],
          ["PUT", "/api/pools"],
          // The kill switch, retention and exports, and the installation's own Settings.
          ["POST", "/api/kill-switch"],
          ["POST", "/api/record-retention"],
          ["POST", "/api/doc-purge"],
          ["POST", "/api/moved-files"],
          ["POST", "/api/siem-export"],
          ["PUT", "/api/metrics-export"],
          ["GET", "/settings"],
          // A machine's routes and git.
          ["POST", "/api/runner/s1/hello"],
          ["POST", "/api/mcp"],
          ["GET", "/git/afk/afk.git/info/refs"],
        ];
        for (const [method, path] of refused) {
          const v = await as(method, path);
          expect([method, path, v]).toEqual([method, path, { ok: false, reason: expect.stringMatching(/^a proof's steps reach a staging board's pages and API as Admin of its fixture clients/) }]);
        }
      });

      /**
       * Every press an Inbox item's pane makes (`InboxView.tsx` and the panes
       * it opens), by the route and body it sends. A press that answers the
       * item is refused, here or by the route itself where only the todo
       * says it is an ask (`stepsRefusal`, held in the todo routes' tests).
       * A press that acts on the thing the item names, as that thing's own
       * page does, is a step: a fixture role switched on, a session ended
       * and its todo taken off Activity.
       */
      const INBOX_PRESSES: { item: string; method: string; path: string; body: object; reached: boolean | "by its route" }[] = [
        { item: "question", method: "POST", path: "/api/sessions/s1/answer", body: { answers: {} }, reached: false },
        { item: "question, declined", method: "POST", path: "/api/sessions/s1/answer", body: { decline: true }, reached: false },
        { item: "question, stored", method: "POST", path: "/api/questions/q1/answer", body: { answers: {} }, reached: false },
        { item: "delivery or permission", method: "POST", path: "/api/sessions/s1/permission", body: { allow: true }, reached: false },
        { item: "command", method: "POST", path: "/api/terminal", body: {}, reached: false },
        { item: "sitting", method: "POST", path: "/api/products/p1/sittings", body: {}, reached: false },
        { item: "sitting, answered", method: "POST", path: "/api/products/p1/sittings/answer", body: {}, reached: false },
        { item: "ask, Done", method: "PATCH", path: "/api/todos/t1", body: { state: "closed", outcome: "done" }, reached: "by its route" },
        { item: "ask, Decline", method: "PATCH", path: "/api/todos/t1", body: { state: "closed", outcome: "wont_do", reason: "x" }, reached: "by its route" },
        { item: "ask, paste", method: "POST", path: "/api/todos/t1/paste", body: { value: "k" }, reached: false },
        { item: "ask, sent back", method: "POST", path: "/api/todos/t1/send-back", body: {}, reached: false },
        { item: "ask, a step ticked", method: "POST", path: "/api/todos/t1/tick", body: { step: 1, done: true }, reached: false },
        { item: "amendment", method: "POST", path: "/api/products/p1/amendments/a1", body: { accept: true }, reached: false },
        { item: "held setting, approve", method: "POST", path: "/api/held-settings/h1", body: {}, reached: false },
        { item: "held setting, decline", method: "DELETE", path: "/api/held-settings/h1", body: {}, reached: false },
        { item: "by-eye check, set up", method: "POST", path: "/api/by-eye/b1/set-up", body: {}, reached: false },
        { item: "by-eye check, accept", method: "POST", path: "/api/by-eye/b1/accept", body: {}, reached: false },
        { item: "by-eye check, redirect", method: "POST", path: "/api/by-eye/b1/redirect", body: { words: "x" }, reached: false },
        { item: "journey, accept", method: "POST", path: "/api/products/p1/journeys/J-1/accept", body: {}, reached: false },
        { item: "journey, redirect", method: "POST", path: "/api/products/p1/journeys/J-1/redirect", body: {}, reached: false },
        { item: "still, accept", method: "POST", path: "/api/products/p1/stills/s1/accept", body: {}, reached: false },
        { item: "still, redirect", method: "POST", path: "/api/products/p1/stills/s1/redirect", body: {}, reached: false },
        { item: "let-through", method: "POST", path: "/api/products/p1/let-throughs/l1", body: { answer: "let_through" }, reached: false },
        { item: "place next", method: "POST", path: "/api/products/p1/place-next/n1/answer", body: {}, reached: false },
        { item: "proposal, answer", method: "POST", path: "/api/products/p1/proposals/r1/answer", body: {}, reached: false },
        { item: "proposal, message", method: "POST", path: "/api/products/p1/proposals/r1/messages", body: {}, reached: false },
        { item: "delivery, override", method: "POST", path: "/api/products/p1/deliveries/d1/override", body: {}, reached: false },
        { item: "stuck, let go", method: "POST", path: "/api/sessions/s1/let-go", body: {}, reached: false },
        { item: "stuck, revive", method: "POST", path: "/api/sessions/s1/message", body: { text: "x" }, reached: false },
        { item: "read marks, opened", method: "POST", path: "/api/inbox/opened", body: { key: "k" }, reached: false },
        { item: "read marks, seen", method: "POST", path: "/api/inbox/seen", body: { keys: ["k"] }, reached: false },
        { item: "role off, switched on", method: "PATCH", path: "/api/products/p1/roles", body: { role: "security_lead", on: true }, reached: true },
        { item: "stuck, end the session", method: "POST", path: "/api/sessions/s1/end", body: {}, reached: true },
        { item: "stuck, off Activity", method: "DELETE", path: "/api/todos/t1/activity", body: {}, reached: true },
      ];

      it("is refused every press that answers an Inbox item, by the route and body each pane sends", async () => {
        const served = (p: { method: string; path: string }) =>
          Object.entries(API_ROUTES).some(([r, m]) => p.method in m && new RegExp(`^${r.replace(/\[[^\]]+\]/g, "[^/]+")}$`).test(p.path));
        expect(INBOX_PRESSES.filter((p) => !served(p)).map((p) => `${p.method} ${p.path}`)).toEqual([]);
        for (const p of INBOX_PRESSES) {
          const v = await as(p.method, p.path);
          expect([p.item, v.ok]).toEqual([p.item, p.reached !== false]);
        }
      });

      it("is held from every route the manifest names under those nouns, by every method it serves, a route added later included", () => {
        const NEVER_NOUNS = /people|provider-groups|grants|\/auth\/|sign-in|^\/link$|egress|connection|git-of-record|vercel|credential|delivery-secret|kill-switch|retention|doc-purge|moved-files|siem|metrics-export|\/answer$|\/accept$|\/redirect$|\/retire$|override$|sittings|kick-offs|amendments|let-throughs|hand-back|send-back|\/paste$|\/tick$|set-up$|let-go|\/permission$|\/message$|\/messages$|inbox\/(opened|seen)$|^\/settings$|^\/api\/settings\//;
        const routes = [...Object.entries(API_ROUTES).map(([r, m]) => [r, Object.keys(m)] as const), ...Object.keys(PAGES).map((r) => [r, ["GET"]] as const)];
        const named = routes.filter(([r]) => NEVER_NOUNS.test(r));
        expect(named.length).toBeGreaterThan(60);
        const reached = named.flatMap(([r, methods]) => methods.filter((m) => steps(concrete(r), m)).map((m) => `${m} ${r}`));
        expect(reached).toEqual([]);
        // Accounts, pools and guardrails it reads, and never writes.
        const readsAlone = routes.filter(([r]) => /^\/api\/(accounts|pools)(\/|$)|\/guardrails$/.test(r) && !NEVER_NOUNS.test(r));
        expect(readsAlone.length).toBeGreaterThan(8);
        for (const [r, methods] of readsAlone) {
          for (const m of methods) expect([m, r, steps(concrete(r), m)]).toEqual([m, r, m === "GET"]);
        }
      });

      it("reaches no route a Settings card calls, by any method, but the accounts and pools reads and the board's own (AFK-9140)", () => {
        const { routes } = settingsCardCalls();
        expect(routes.filter(([, r]) => !r).map(([p]) => p)).toEqual([]);
        expect(routes.length).toBeGreaterThan(40);
        // What a card calls that a proof's steps take: the client and product the board shows, as Admin of its fixture clients, and public metadata.
        const OPEN: Record<string, string> = {
          "/api/clients/[id]": "the fixture client the board shows, which the steps' Admin sight writes",
          "/api/products/[id]": "the fixture product the board shows, which the steps' Admin sight writes",
          "/api/issuer": "afk's issuer URL, public to anyone, as its OpenID documents are",
        };
        const READS_ALONE = /^\/api\/(accounts|pools)(\/|$)/;
        const reached = [...new Set(routes.map(([, r]) => r!))].flatMap((r) => Object.keys(API_ROUTES[r]).filter((m) => steps(concrete(r), m)).map((m) => `${m} ${r}`));
        expect(reached.filter((line) => { const [m, r] = line.split(" "); return !(r in OPEN) && !(m === "GET" && READS_ALONE.test(r)); })).toEqual([]);
        expect(Object.keys(OPEN).filter((r) => !reached.some((line) => line.endsWith(` ${r}`)))).toEqual([]);
        // The Claude accounts card is still read, and never written.
        expect(reached).toEqual(expect.arrayContaining(["GET /api/accounts", "GET /api/pools"]));
        // The pages themselves stay open: each is SettingsScreen's shell, every datum from a card's call above.
        for (const page of ["/c/acme/settings", "/c/acme/settings/all", "/p/afk/settings", "/p/afk/settings/client", "/p/afk/settings/all"]) expect([page, steps(page)]).toEqual([page, true]);
        // The routes AFK-9140 found missing, each named.
        for (const [m, p] of [["GET", "/api/approvals-needed"], ["GET", "/api/todos/x/account"], ["PATCH", "/api/todos/x/account"], ["GET", "/api/todos/x/tools"], ["PATCH", "/api/todos/x/tools"], ["POST", "/api/products/x/repos/push"]]) {
          expect([m, p, steps(p, m)]).toEqual([m, p, false]);
        }
      });

      it("reaches no route that pushes a product's repos or reaches a git host, by any method it serves (AFK-9140)", () => {
        const forge = forgeRoutes();
        expect(forge).toEqual(expect.arrayContaining(["/api/products/[id]/repos/push", "/api/products/[id]/repos", "/api/clients/[id]/connections/[connectionId]/host-key", "/api/clients/[id]/connections/github"]));
        expect(forge.filter((r) => !(r in API_ROUTES))).toEqual([]);
        const reached = forge.flatMap((r) => Object.keys(API_ROUTES[r]).filter((m) => steps(concrete(r), m)).map((m) => `${m} ${r}`));
        // A repo's settings, which the route refuses the steps but its toolchain (AFK-12862, `stepsRepoRefusal`).
        expect(reached).toEqual(["PATCH /api/products/[id]/repos"]);
      });

      it("is refused everywhere but a staging hub", () => {
        for (const [method, path] of [["GET", "/"], ["GET", "/p/afk/todos"], ["POST", "/api/todos"]]) {
          expect([method, path, steps(path, method, false)]).toEqual([method, path, false]);
        }
      });

    describe("a proof's steps carrying their session's ref, as Proof session (AFK-9601)", () => {
      const withRef = { ...staging, driver: (t: string) => (t === "afkenv1.steps.ref" ? { host: "stg.example.test", proof: false, steps: true, session: "AFK-9601" } : staging.driver(t)) };
      const as = (method: string, path: string, token = "afkenv1.steps.ref") => whoIs(req({ ...driverDoor, authorization: `Bearer ${token}` }), null, { ...withRef, request: { method, path } });
      const named = (path: string, method = "GET", onStaging = true) => driverReaches(path, onStaging, method, false, true, true);
      const bare = (path: string, method = "GET") => driverReaches(path, true, method, false, true);
      const routes = [...Object.entries(API_ROUTES).map(([r, m]) => [r, Object.keys(m)] as const), ...Object.keys(PAGES).map((r) => [r, ["GET"]] as const)];
      const each = routes.flatMap(([r, methods]) => methods.map((m) => [m, r] as const));

      it("is let in as the steps, with the leasing session's ref the token carries", async () => {
        expect(await as("POST", "/api/sessions/s1/answer")).toEqual({ ok: true, who: { kind: "driver", host: "stg.example.test", steps: true, session: "AFK-9601" } });
        // Still a machine to every reader of the header: the proxy names Proof session, never whoIs.
        expect(personOf({ kind: "driver", host: "stg.example.test", steps: true, session: "AFK-9601" })).toBe("driver:steps:stg.example.test");
      });

      /**
       * What a ref lifts from STEPS_NEVER, route by route (the plan's part A
       * 5), and what it names that the steps already reach. Every other route
       * the steps are refused stays refused, and every route they reach they
       * reach as before.
       */
      const LIFTED = [
        "POST /api/inbox/opened",
        "POST /api/inbox/seen",
        "POST /api/questions/[id]/answer",
        "POST /api/sessions/[id]/answer",
        "POST /api/sessions/[id]/message",
        // Beside Let it go, a fixture repo's Pull requests item, live (AFK-11839): the route refuses every other card.
        "POST /api/sessions/[id]/let-go", "POST /api/sessions/[id]/permission",
        "POST /api/todos/[id]/send-back",
        "POST /api/products/[id]/journeys/[ref]/accept",
        "POST /api/products/[id]/journeys/[ref]/redirect",
        "POST /api/products/[id]/journeys/[ref]/retire",
        "POST /api/products/[id]/stills/[stillId]/accept",
        "POST /api/products/[id]/stills/[stillId]/redirect",
        // A kick-off and its sitting, a proposal and What to place next (AFK-9887), each told as Proof session's.
        "POST /api/products/[id]/kick-offs",
        "POST /api/products/[id]/sittings",
        "POST /api/products/[id]/sittings/answer",
        "POST /api/products/[id]/sittings/place",
        "POST /api/products/[id]/sittings/message",
        "POST /api/products/[id]/sittings/finish",
        "POST /api/products/[id]/sittings/end",
        "POST /api/products/[id]/proposals/[proposalId]/answer",
        "POST /api/products/[id]/proposals/[proposalId]/messages",
        "POST /api/products/[id]/place-next/[placeNextId]/answer", ...FIXTURE_SETTINGS_LIFTED, "POST /api/products/[id]/egress", ...FIXTURE_CONNECTIONS_LIFTED, // the egress route is a fixture product's egress write (AFK-13476)
      ];
      /** Whole families lifted by any method: an Amendment's and a let-through's. */
      const LIFTED_FAMILIES = /^\/api\/products\/\[id\]\/(amendments|let-throughs)(\/|$)/;

      it("lifts from what the steps are refused exactly the routes that record a decision about fixture work, route by route", () => {
        const lifted = each.filter(([m, r]) => !bare(concrete(r), m) && named(concrete(r), m)).map(([m, r]) => `${m} ${r}`);
        expect(lifted.filter((l) => !LIFTED.includes(l) && !LIFTED_FAMILIES.test(l.split(" ")[1]))).toEqual([]);
        expect(LIFTED.filter((l) => !lifted.includes(l))).toEqual([]);
        expect(lifted.filter((l) => LIFTED_FAMILIES.test(l.split(" ")[1])).length).toBeGreaterThan(1);
        // Nothing the steps reach is taken away.
        expect(each.filter(([m, r]) => bare(concrete(r), m) && !named(concrete(r), m)).map(([m, r]) => `${m} ${r}`)).toEqual([]);
      });

      it("keeps every other route the steps are refused refused, what stays a person's among them", () => {
        for (const [m, p] of [
          ["POST", "/api/sessions/s1/override"],
          ["POST", "/api/sessions/s1/owner"],
          ["POST", "/api/sessions/s1/screens/control"],
          ["POST", "/api/todos/t1/owner"],
          ["POST", "/api/todos/t1/paste"],
          ["POST", "/api/todos/t1/hand-back"],
          ["POST", "/api/by-eye/b1/accept"],
          ["POST", "/api/by-eye/b1/set-up"],
          ["POST", "/api/products/p1/deliveries/d1/override"],
          ["POST", "/api/held-settings/h1"],
          ["POST", "/api/terminal"],
          ["GET", "/api/people"],
          ["POST", "/api/people/grants"],
          ["POST", "/api/kill-switch"],
          ["GET", "/settings"],
          ["POST", "/api/mcp"],
          ["GET", "/git/afk/afk.git/info/refs"],
          // Feedback on the demo itself is a person's look, as a by-eye check is (AFK-9887, on AFK-9525's answer).
          ["POST", "/api/products/p1/sittings/feedback"],
          // Egress beyond a fixture product's own write (AFK-13476): its list's reads, any path under it, and a client's list.
          ["GET", "/api/products/p1/egress"],
          ["POST", "/api/products/p1/egress/suggestions"],
          ["POST", "/api/clients/c1/egress"],
          // Connections beyond a fixture product's uses (AFK-13709): a client's own, every callback, and making, moving or giving one.
          ["GET", "/api/clients/c1/connections"],
          ["POST", "/api/clients/c1/connections"],
          ["PATCH", "/api/clients/c1/connections/c1"],
          ["DELETE", "/api/clients/c1/connections/c1"],
          ["POST", "/api/clients/c1/connections/c1/land"],
          ["POST", "/api/clients/c1/connections/c1/host-key"],
          ["POST", "/api/clients/c1/connections/check"],
          ["POST", "/api/clients/c1/connections/github"],
          ["POST", "/api/clients/c1/connections/vercel"],
          ["GET", "/api/connections"],
          ["GET", "/api/connections/github/callback"],
          ["GET", "/api/connections/github-app/callback"],
          ["POST", "/api/connections/c1/give"],
          ["PUT", "/api/products/p1/connections"],
          ["POST", "/api/products/p1/connections/c1"],
        ]) {
          expect([m, p, named(p, m)]).toEqual([m, p, false]);
        }
      });

      it("names its own Inbox's reads, a todo's PATCH, which the route reads as an ask's Done or Decline alone, and a session's start", () => {
        for (const p of ["/api/inbox", "/api/inbox/history", "/api/inbox/asker"]) {
          expect([p, bare(p), named(p), namesProofSession(p, "GET"), namesProofSession(p, "POST")]).toEqual([p, true, true, true, false]);
        }
        expect([namesProofSession("/api/todos/t1", "PATCH"), namesProofSession("/api/todos/t1", "DELETE"), namesProofSession("/api/todos/t1/activity", "DELETE")]).toEqual([true, false, false]);
        // A session's start is Proof session's (AFK-12497), so its first words reach it as a peer's; the list stays a machine's read.
        expect([bare("/api/explorations", "POST"), named("/api/explorations", "POST")]).toEqual([true, true]);
        expect(["POST", "GET", "HEAD", "PATCH"].map((m) => namesProofSession("/api/explorations", m))).toEqual([true, false, false, false]);
        expect(namesProofSession("/api/explorations/x", "POST")).toBe(false);
      });

      /** Every press an Inbox pane makes, as Proof session: answered as it, or refused. */
      const AS_PROOF_SESSION: Record<string, boolean> = {
        question: true,
        "question, declined": true,
        "question, stored": true,
        "delivery or permission": true, // A fixture repo's Pull requests item alone (AFK-11839): the route refuses every other card.
        command: false,
        sitting: true,
        "sitting, answered": true,
        "ask, Done": true,
        "ask, Decline": true,
        "ask, paste": false,
        "ask, sent back": true,
        // A tick is a person's progress on their own ask, never Proof session's (AFK-10866).
        "ask, a step ticked": false,
        amendment: true,
        "held setting, approve": false,
        "held setting, decline": false,
        "by-eye check, set up": false,
        "by-eye check, accept": false,
        "by-eye check, redirect": false,
        "journey, accept": true,
        "journey, redirect": true,
        "still, accept": true,
        "still, redirect": true,
        "let-through": true,
        "place next": true,
        "proposal, answer": true,
        "proposal, message": true,
        "delivery, override": false,
        "stuck, let go": true,
        "stuck, revive": true,
        "read marks, opened": true,
        "read marks, seen": true,
        "role off, switched on": false,
        "stuck, end the session": false,
        "stuck, off Activity": false,
      };

      it("answers each Inbox pane's press as Proof session, or is refused it, as the Security standard lists", async () => {
        expect(INBOX_PRESSES.map((p) => p.item).filter((i) => !(i in AS_PROOF_SESSION))).toEqual([]);
        for (const p of INBOX_PRESSES) {
          const v = await as(p.method, p.path);
          const proofSession = namesProofSession(p.path, p.method);
          expect([p.item, proofSession]).toEqual([p.item, AS_PROOF_SESSION[p.item]]);
          // Each is let in where it is Proof session's or a step the steps take anyway.
          expect([p.item, v.ok]).toEqual([p.item, proofSession || p.reached !== false]);
        }
      });

      it("is refused everywhere but a staging hub", () => {
        for (const [m, p] of [["POST", "/api/sessions/s1/answer"], ["GET", "/api/inbox"]]) expect([m, p, named(p, m, false)]).toEqual([m, p, false]);
      });
    });

    describe("a replay's fixture settings, as Proof session (AFK-13307)", () => {
      const withRef = { ...staging, driver: (t: string) => (t === "afkenv1.steps.ref" ? { host: "stg.example.test", proof: false, steps: true, session: "AFK-13307" } : staging.driver(t)) };
      const as = (method: string, path: string, token = "afkenv1.steps.ref") => whoIs(req({ ...driverDoor, authorization: `Bearer ${token}` }), null, { ...withRef, request: { method, path } });
      const named = (path: string, method = "GET") => driverReaches(path, true, method, false, true, true);
      const bare = (path: string, method = "GET") => driverReaches(path, true, method, false, true);

      it("names a replay's fixture settings by their own method alone, and refuses them to steps that carry no ref (AFK-13307)", async () => {
        const SETTINGS: [string, string][] = [
          ["PUT", "/api/pools"],
          ["GET", "/api/settings/models"],
          ["PATCH", "/api/settings/models"],
          ["GET", "/api/todos/t1/account"],
          ["PATCH", "/api/todos/t1/account"],
          ["GET", "/api/todos/t1/tools"],
          ["PATCH", "/api/todos/t1/tools"],
          ["POST", "/api/accounts/a1/check"],
        ];
        for (const [m, p] of SETTINGS) {
          expect([m, p, namesProofSession(p, m), (await as(m, p)).ok, (await as(m, p, "afkenv1.steps")).ok]).toEqual([m, p, true, true, false]);
        }
        // Every other write on accounts and pools, and the settings above by another method, stays refused, with a ref or without.
        for (const [m, p] of [
          ["POST", "/api/accounts"],
          ["PATCH", "/api/accounts/a1"],
          ["DELETE", "/api/accounts/a1"],
          ["PUT", "/api/accounts/a1/holder"],
          ["POST", "/api/accounts/sign-in"],
          ["PUT", "/api/accounts/shares"],
          ["PUT", "/api/settings/models"],
          ["DELETE", "/api/todos/t1/account"],
          ["PUT", "/api/settings"],
        ]) {
          expect([m, p, namesProofSession(p, m), named(p, m)]).toEqual([m, p, false, false]);
        }
        // A Check's read of how it ends (AFK-13737): Proof session's with a ref, held by its route to an account it may check.
        // Without a ref the door still lets the steps' read through, and the manifest refuses it, the copy driver's sight holding no All clients' Admin.
        expect([named("/api/accounts/a1/check"), namesProofSession("/api/accounts/a1/check", "GET"), (await as("GET", "/api/accounts/a1/check")).ok]).toEqual([true, true, true]);
        expect(bare("/api/accounts/a1/check")).toBe(true);
        const copyDriver: Sight = { all: "member", clients: { c1: "admin" }, products: { p1: "admin" } };
        const scopes: ManifestLookups = { scopeOf: async () => null, home: async () => null, clientOf: async () => null };
        const read = (fixture: boolean) => decide("GET", new URL("http://afk.test/api/accounts/a1/check"), copyDriver, scopes, fixture);
        expect([(await read(false)).ok, (await read(true)).ok]).toEqual([false, true]);
      });
    });
    });
  });

  it("hands a /link page's code to the sign-in, and refuses the request with why where it is refused (AFK-1937)", async () => {
    const codes: (string | null | undefined)[] = [];
    const linking: Lookups = {
      ...hub,
      signIn: async (s, code) => {
        codes.push(code);
        if (code === "bad") throw new Error("that link code is not one this AFK knows");
        return { id: code === "good" ? "p-mac" : "p-ada", name: s.name };
      },
    };
    const door = { [DOOR_HEADER]: "people", [ID_TOKEN_HEADER]: "good" };
    const at = (linkCode?: string): Lookups => ({ ...linking, request: { method: "GET", path: "/link", linkCode } });
    const linked = await whoIs(req(door), null, at("good"));
    expect(linked.ok && linked.who.kind === "person" && linked.who.person.id).toBe("p-mac");
    expect(await whoIs(req(door), null, at("bad"))).toEqual({ ok: false, reason: "that link code is not one this AFK knows" });
    expect((await whoIs(req(door), null, at())).ok).toBe(true);
    expect(codes).toEqual(["good", "bad", null]);
  });

  it("refuses the people route on a hub with no identity provider", async () => {
    expect((await whoIs(req({ [DOOR_HEADER]: "people", [ID_TOKEN_HEADER]: "good" }), null, { ...hub, idToken: undefined })).ok).toBe(false);
  });

  it("lets a machine in on the machines route by its token alone, never by a person header", async () => {
    const machines = { [DOOR_HEADER]: "machines" };
    expect(await whoIs(req({ ...machines, [CELL_HEADER]: "afkcell.c1", authorization: `Bearer ${TOKEN}` }), null, hub)).toEqual({
      ok: true,
      who: { kind: "runner", sessionId: "s1" },
    });
    expect(await whoIs(req({ ...machines, authorization: "Bearer afkmac.ok" }), null, { ...hub, request: { method: "POST", path: "/api/macs/agent/poll" } })).toEqual({
      ok: true,
      who: { kind: "mac", macId: "m1" },
    });
    expect((await whoIs(req({ ...machines, authorization: "Bearer guess" }), null, hub)).ok).toBe(false);
    expect((await whoIs(req({ ...machines, [DOOR_PERSON_HEADER]: "avery@example.com" }), null, hub)).ok).toBe(false);
  });

  it("refuses everything that did not come through the door: Tailscale, loopback and a bare token", async () => {
    expect((await whoIs(req({ "tailscale-user-login": USER }), null, hub)).ok).toBe(false);
    expect((await whoIs(req({ "x-forwarded-for": "127.0.0.1" }), "127.0.0.1", hub)).ok).toBe(false);
    expect((await whoIs(req({ authorization: `Bearer ${TOKEN}` }), "127.0.0.1", hub)).ok).toBe(false);
    expect((await whoIs(req({ [DOOR_HEADER]: "elsewhere", [DOOR_PERSON_HEADER]: USER }), null, hub)).ok).toBe(false);
  });
});

describe("a session's token (AFK-639)", () => {
  const at = (path: string, more: Partial<Lookups> = {}): Lookups => ({ ...lookups, request: { method: "POST", path }, ...more });
  const bearer = { "x-forwarded-for": "10.42.0.5", authorization: `Bearer ${TOKEN}` };

  it("reaches its own runner's routes and afk's remote, and nothing else", async () => {
    expect((await whoIs(req(bearer), null, at("/api/runner/s1/mcp/harness"))).ok).toBe(true);
    expect((await whoIs(req(bearer), null, at("/git/afk/afk.git/git-receive-pack"))).ok).toBe(true);
    for (const path of ["/api/runner/s2/hello", "/api/sessions/s2/answer", "/api/sessions/s1/permission", "/api/products", "/api/mcp", "/api/clients/c1/delivery-secrets/hub-deliverer"]) {
      const v = await whoIs(req(bearer), null, at(path));
      expect(v).toEqual({ ok: false, reason: "a session's token reaches only the routes of its own runner, its git and its Mac service jobs" });
    }
  });

  it("reaches the Mac service's jobs, mac.mjs to read, and its own simulator pipe, by name (AFK-965)", async () => {
    const get = (path: string): Lookups => ({ ...lookups, request: { method: "GET", path } });
    for (const path of ["/api/macs/jobs", "/api/macs/jobs/j1", "/api/macs/jobs/j1/sim", "/api/macs/jobs/j1/appium/session"]) {
      expect((await whoIs(req(bearer), null, at(path))).ok).toBe(true);
    }
    expect((await whoIs(req(bearer), null, get("/api/macs/mac.mjs"))).ok).toBe(true);
    expect((await whoIs(req(bearer), null, at("/api/macs/mac.mjs"))).ok).toBe(false);
    expect((await whoIs(req(bearer), null, get("/runner/s1/sim/afkl-0123abcd.sock"))).ok).toBe(true);
    for (const path of ["/runner/s2/sim/afkl-0123abcd.sock", "/api/macs", "/api/macs/agent/poll", "/api/macs/join-codes", "/api/macs/setup.sh", "/api/macs/jobsx", "/mac-stream/v1"]) {
      expect((await whoIs(req(bearer), null, get(path))).ok).toBe(false);
    }
  });

  it("reaches its own browser's screen pipe, and no other session's (AFK-963)", async () => {
    const get = (path: string): Lookups => ({ ...lookups, request: { method: "GET", path } });
    expect((await whoIs(req(bearer), null, get("/runner/s1/cdp/AbCd_-0123456789"))).ok).toBe(true);
    expect((await whoIs(req(bearer), null, get("/runner/s2/cdp/AbCd_-0123456789"))).ok).toBe(false);
    expect((await whoIs(req(bearer), null, get("/screen/s1/ABCDEF0123456789"))).ok).toBe(false);
  });

  it("reaches its own pod's port pipe, and no other session's (AFK-1157)", async () => {
    const get = (path: string): Lookups => ({ ...lookups, request: { method: "GET", path } });
    expect((await whoIs(req(bearer), null, get("/runner/s1/fwd/AbCd_-0123456789"))).ok).toBe(true);
    expect((await whoIs(req(bearer), null, get("/runner/s2/fwd/AbCd_-0123456789"))).ok).toBe(false);
    expect((await whoIs(req(bearer), null, get("/mac-forward/j1/session/3000"))).ok).toBe(false);
  });

  it("reaches its own pod's shell pipe, and no other session's (AFK-964)", async () => {
    const get = (path: string): Lookups => ({ ...lookups, request: { method: "GET", path } });
    expect((await whoIs(req(bearer), null, get("/runner/s1/pty/AbCd_-0123456789"))).ok).toBe(true);
    expect((await whoIs(req(bearer), null, get("/runner/s2/pty/AbCd_-0123456789"))).ok).toBe(false);
    expect((await whoIs(req(bearer), null, get("/pty/AbCd_-0123456789"))).ok).toBe(false);
  });

  it("opens no terminal: the side port's upgrade names no route", async () => {
    expect((await whoIs(req(bearer), null, { ...lookups, request: undefined })).ok).toBe(false);
  });

  it("is taken on a hub only from the cell that serves its client", async () => {
    const hub: Lookups = { ...at("/api/runner/s1/hello"), door: true, runnerInCell: (_s, cell) => cell === "afkcell.c1" };
    const machines = { [DOOR_HEADER]: "machines", authorization: `Bearer ${TOKEN}` };
    expect((await whoIs(req({ ...machines, [CELL_HEADER]: "afkcell.c1" }), null, hub)).ok).toBe(true);
    expect(await whoIs(req({ ...machines, [CELL_HEADER]: "afkcell.c2" }), null, hub)).toEqual({
      ok: false,
      reason: "a session's token is taken only from the cell that serves its client",
    });
    expect((await whoIs(req(machines), null, hub)).ok).toBe(false);
    expect((await whoIs(req(machines), null, { ...hub, runnerInCell: undefined })).ok).toBe(false);
  });

  it("lets a boot ticket reach the boot's trade alone", async () => {
    const ticket = { "x-forwarded-for": "10.42.0.5", authorization: "Bearer afkboot.abcdefghijklmnopqrstuvwx" };
    expect(await whoIs(req(ticket), null, at(BOOT_PATH))).toEqual({ ok: true, who: { kind: "boot" } });
    expect((await whoIs(req(ticket), null, at("/api/runner/s1/hello"))).ok).toBe(false);
    expect(personOf({ kind: "boot" })).toBe("boot");
  });
});

describe("a held runner's hello through a store outage (AFK-2837)", () => {
  const HELD = "held-token";
  const out = async (): Promise<never> => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
  };
  /** The store refusing connections; the runner link for s1 held in memory. */
  const outage = (path = "/api/runner/s1/hello", more: Partial<Lookups> = {}): Lookups => ({
    user: async () => USER,
    macPerson: out,
    runner: out,
    heldRunner: (sessionId, bearer) => sessionId === "s1" && bearer === HELD,
    request: { method: "POST", path },
    ...more,
  });
  const held = (via: Record<string, string>) => req({ ...via, authorization: `Bearer ${HELD}` });

  it("passes a held runner's hello without the store, on loopback and off the machine", async () => {
    const vias: Record<string, string>[] = [{ "x-forwarded-for": "127.0.0.1" }, { "x-forwarded-for": "100.64.0.9" }];
    for (const via of vias) {
      expect(await whoIs(held(via), null, outage())).toEqual({ ok: true, who: { kind: "runner", sessionId: "s1" } });
    }
  });

  it("asks the store about anything else, so it is no runner while the store is out", async () => {
    const loop = { "x-forwarded-for": "127.0.0.1" };
    // A token it doesn't hold, a held token named for another session, and a dropped link.
    await expect(whoIs(req({ ...loop, authorization: "Bearer someone-else" }), null, outage())).rejects.toThrow(/ECONNREFUSED/);
    await expect(whoIs(held(loop), null, outage("/api/runner/s2/hello"))).rejects.toThrow(/ECONNREFUSED/);
    await expect(whoIs(held(loop), null, outage(undefined, { heldRunner: () => false }))).rejects.toThrow(/ECONNREFUSED/);
    // The held runner's other routes, and its hello by any method but POST.
    await expect(whoIs(held(loop), null, outage("/api/runner/s1/events"))).rejects.toThrow(/ECONNREFUSED/);
    await expect(whoIs(held(loop), null, { ...outage(), request: { method: "GET", path: "/api/runner/s1/hello" } })).rejects.toThrow(/ECONNREFUSED/);
    await expect(whoIs(held(loop), null, outage("/api/runner/s1/hello/x"))).rejects.toThrow(/ECONNREFUSED/);
  });

  it("is never asked on a hub, where a runner's token must come from its client's cell", async () => {
    let asked = false;
    const hub = outage(undefined, { door: true, heldRunner: () => (asked = true), runnerInCell: (_s, cell) => cell === "afkcell.c1" });
    const machines = { [DOOR_HEADER]: "machines", [CELL_HEADER]: "afkcell.c2" };
    await expect(whoIs(held(machines), null, hub)).rejects.toThrow(/ECONNREFUSED/);
    expect(asked).toBe(false);
  });

  it("leaves a runner the store knows as it was, with the store up", async () => {
    const up = outage(undefined, { macPerson: async () => ME, runner: (hash) => (hash === hashToken(TOKEN) ? "s1" : null) });
    expect(await whoIs(req({ "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${TOKEN}` }), null, up)).toEqual({
      ok: true,
      who: { kind: "person", person: ME, via: "loopback" },
    });
    expect(await whoIs(req({ "x-forwarded-for": "100.64.0.9", authorization: `Bearer ${TOKEN}` }), null, up)).toEqual({
      ok: true,
      who: { kind: "runner", sessionId: "s1" },
    });
  });
});

describe("a Mac's token (AFK-1138)", () => {
  const mac: Lookups = { ...lookups, mac: (t) => (t === "afkmac.ok" ? "m1" : null) };
  const at = (method: string, path: string): Lookups => ({ ...mac, request: { method, path } });
  const bearer = { "x-forwarded-for": "100.64.0.9", authorization: "Bearer afkmac.ok" };
  const REFUSED = { ok: false, reason: "a Mac's token reaches only the routes of its agent, afk's remote and its side-port streams" };

  it("reaches its agent's routes, the agent's source, afk's remote and its side-port streams", async () => {
    for (const path of ["/api/macs/agent/hello", "/api/macs/agent/poll", "/api/macs/agent/report", "/api/macs/agent/signing", "/api/macs/agent/whoami"]) {
      expect(await whoIs(req(bearer), null, at("POST", path))).toEqual({ ok: true, who: { kind: "mac", macId: "m1" } });
    }
    for (const path of ["/api/macs/agent-source", "/git/shop/shop.git/info/refs", "/mac-stream/v1", "/mac-forward/f1/web/3000"]) {
      expect((await whoIs(req(bearer), null, at("GET", path))).ok).toBe(true);
    }
  });

  it("is refused everywhere else, with why", async () => {
    for (const path of ["/api/products/p1/todos", "/api/macs", "/api/macs/m1", "/api/macs/join-codes", "/api/macs/jobs", "/api/macs/agent-sourcex", "/api/cells/agent/poll", "/api/runner/s1/hello", "/api/mcp", "/runner/s1/sim/x.sock", "/pty/AbCd"]) {
      expect([path, await whoIs(req(bearer), null, at("POST", path))]).toEqual([path, REFUSED]);
    }
  });

  it("opens no terminal: an upgrade that names no route is refused", async () => {
    expect(await whoIs(req(bearer), null, { ...mac, request: undefined })).toEqual(REFUSED);
  });
});

describe("a Mac at the hub's join door (AFK-1931)", () => {
  const hub: Lookups = { ...lookups, door: true, macJoinCode: (c) => c === "live-code" };
  const join = { [DOOR_HEADER]: "join" };
  const at = (method: string, path: string): Lookups => ({ ...hub, request: { method, path } });

  it("admits the trade, and the setup's fetches with a live code", async () => {
    expect(await whoIs(req(join), null, at("POST", "/api/macs/agent/join"))).toEqual({ ok: true, who: { kind: "joining" } });
    expect(await whoIs(req(join), null, at("POST", "/api/cells/join"))).toEqual({ ok: true, who: { kind: "joining" } });
    for (const path of ["/api/macs/setup.sh", "/api/macs/agent-source"]) {
      expect(await whoIs(req({ ...join, [JOIN_CODE_HEADER]: "live-code" }), null, at("GET", path))).toEqual({ ok: true, who: { kind: "joining" } });
    }
  });

  it("answers the setup's fetches for no code, a spent one, or another method", async () => {
    for (const headers of [join, { ...join, [JOIN_CODE_HEADER]: "spent-code" }]) {
      const v = await whoIs(req(headers), null, at("GET", "/api/macs/setup.sh"));
      expect(v).toEqual({ ok: false, reason: expect.stringMatching(/only with a live join code/) });
    }
    expect((await whoIs(req({ ...join, [JOIN_CODE_HEADER]: "live-code" }), null, at("POST", "/api/macs/setup.sh"))).ok).toBe(false);
    expect((await whoIs(req(join), null, at("GET", "/api/macs/agent/join"))).ok).toBe(false);
  });

  it("reaches nothing else on the join hostname, whatever it carries", async () => {
    for (const path of ["/api/macs/agent/hello", "/api/macs/agent/certificate", "/api/macs/join-codes", "/api/products", "/git/afk/afk.git/info/refs"]) {
      const v = await whoIs(req({ ...join, [JOIN_CODE_HEADER]: "live-code", authorization: "Bearer afkmac.ok" }), null, at("POST", path));
      expect([path, v]).toEqual([path, { ok: false, reason: "the join hostname reaches a cell's or a Mac's join and nothing else" }]);
    }
  });

  it("lets a joined Mac renew and fetch its setup on machines, with its token", async () => {
    const machines = { [DOOR_HEADER]: "machines", authorization: "Bearer afkmac.ok" };
    const mac: Lookups = { ...hub, mac: (t) => (t === "afkmac.ok" ? "m1" : null) };
    expect(await whoIs(req(machines), null, { ...mac, request: { method: "POST", path: "/api/macs/agent/certificate" } })).toEqual({ ok: true, who: { kind: "mac", macId: "m1" } });
    expect((await whoIs(req(machines), null, { ...mac, request: { method: "GET", path: "/api/macs/setup.sh" } })).ok).toBe(true);
  });
});

describe("the pieces", () => {
  it("reads the nearest hop", () => {
    expect(nearestHop("1.1.1.1, 100.64.0.1", "127.0.0.1")).toBe("100.64.0.1");
    expect(nearestHop(null, "127.0.0.1")).toBe("127.0.0.1");
    expect(nearestHop("", null)).toBeNull();
  });

  it("knows loopback addresses", () => {
    expect(["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"].every(isLoopbackAddress)).toBe(true);
    expect(["100.64.0.1", "::ffff:10.0.0.1", "1127.0.0.1"].some(isLoopbackAddress)).toBe(false);
  });

  it("names who for an answer", () => {
    expect(personOf({ kind: "person", person: ME, via: "tailnet" })).toBe("person:p-me");
    expect(personOf({ kind: "loopback" })).toBe("loopback");
    expect(personOf({ kind: "runner", sessionId: "s1" })).toBe("runner:s1");
  });

  it("reads the node's owner, and none for a tagged node", () => {
    const status = { Self: { UserID: 7, Tags: null }, User: { "7": { LoginName: USER } } };
    expect(ownerOf(status)).toBe(USER);
    expect(ownerOf({ ...status, Self: { UserID: 7, Tags: ["tag:server"] } })).toBeNull();
    expect(ownerOf({})).toBeNull();
  });
});

describe("configuredUser", () => {
  const before = process.env.AFK_USER;
  afterEach(() => {
    if (before === undefined) delete process.env.AFK_USER;
    else process.env.AFK_USER = before;
  });

  it("takes AFK_USER over Tailscale", async () => {
    process.env.AFK_USER = "phone@example.com";
    expect(await configuredUser()).toBe("phone@example.com");
  });

  it("is named by the suite's own AFK_USER, so no test file asks Tailscale or warns of no owner (AFK-4938)", async () => {
    const warn = vi.spyOn(log, "warn");
    try {
      expect(await configuredUser()).toBe("suite@example.com");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the tailscale probe", () => {
  // A Mac with Tailscale's app installed asks that first, so the stub on PATH is never reached.
  it.skipIf(existsSync("/Applications/Tailscale.app"))("reads the tailnet's status, started in the system's temporary directory (AFK-12661)", async () => {
    const tailscale = cwdStub("tailscale", `echo '{"Self":{"DNSName":"mac.fixture.ts.net."}}'`);
    vi.stubEnv("PATH", tailscale.path);
    try {
      expect(await tailnetHost()).toBe("mac.fixture.ts.net");
      expect(tailscale.started()).toEqual([tmpdirSeen()]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(tailscale.bin, { recursive: true, force: true });
    }
  });
});

describe("crossSiteRefusal", () => {
  const board = { host: "127.0.0.1:2350" };

  it("refuses another site's page changing anything, on every method but the safe ones", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(crossSiteRefusal(method, req({ ...board, "sec-fetch-site": "cross-site", origin: "https://evil.example" }))).toMatch(/cross-site/);
    }
  });

  it("refuses a page on another port of the same host, which a browser calls same-site", () => {
    expect(crossSiteRefusal("POST", req({ ...board, "sec-fetch-site": "same-site", origin: "http://127.0.0.1:4877" }))).toMatch(/same-site/);
  });

  it("lets the board's own pages and the user's own navigation through", () => {
    expect(crossSiteRefusal("POST", req({ ...board, "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:2350" }))).toBeNull();
    expect(crossSiteRefusal("POST", req({ ...board, "sec-fetch-site": "none" }))).toBeNull();
  });

  it("never judges a request that changes nothing", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
      expect(crossSiteRefusal(method, req({ ...board, "sec-fetch-site": "cross-site", origin: "https://evil.example" }))).toBeNull();
    }
  });

  it("lets callers that are no browser through: curl, a runner, the Mac agent", () => {
    expect(crossSiteRefusal("POST", req(board))).toBeNull();
    // Node's fetch, which the runner and scripts use, sends Sec-Fetch-Mode but neither Sec-Fetch-Site nor Origin.
    expect(crossSiteRefusal("POST", req({ ...board, "sec-fetch-mode": "cors", "user-agent": "node" }))).toBeNull();
  });

  it("lets a bearer token through whatever else the request says", () => {
    expect(crossSiteRefusal("POST", req({ ...board, authorization: "Bearer afkmac.x", "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" }))).toBeNull();
    expect(crossSiteRefusal("POST", req({ ...board, authorization: `Bearer ${TOKEN}`, origin: "null" }))).toBeNull();
  });

  describe("an older browser, with Origin and no Sec-Fetch-Site", () => {
    it("lets the request's own host and port through", () => {
      expect(crossSiteRefusal("POST", req({ ...board, origin: "http://127.0.0.1:2350" }))).toBeNull();
      expect(crossSiteRefusal("POST", req({ host: "127.0.0.1:2350", "x-forwarded-host": "mac.tail1234.ts.net", origin: "https://mac.tail1234.ts.net" }))).toBeNull();
    });

    it("refuses another host, another port, and an opaque origin", () => {
      expect(crossSiteRefusal("POST", req({ ...board, origin: "https://evil.example" }))).toMatch(/evil\.example/);
      expect(crossSiteRefusal("POST", req({ ...board, origin: "http://127.0.0.1:4877" }))).not.toBeNull();
      expect(crossSiteRefusal("POST", req({ ...board, origin: "http://localhost:2350" }))).not.toBeNull();
      expect(crossSiteRefusal("POST", req({ ...board, origin: "null" }))).not.toBeNull();
      expect(crossSiteRefusal("POST", req({ origin: "http://127.0.0.1:2350" }))).not.toBeNull();
    });
  });
});

describe("fromAnotherSite", () => {
  it("judges a GET too, for the routes whose clients only speak GET", () => {
    expect(fromAnotherSite(req({ host: "127.0.0.1:2350", "sec-fetch-site": "cross-site" }))).toMatch(/cross-site/);
    expect(fromAnotherSite(req({ host: "127.0.0.1:2350", "sec-fetch-site": "same-origin" }))).toBeNull();
    // git, curl: no browser headers at all.
    expect(fromAnotherSite(req({ host: "127.0.0.1:2350", "user-agent": "git/2.50.1" }))).toBeNull();
  });
});

describe("displayNameOf (AFK-978)", () => {
  const status = { User: { "7": { LoginName: "Avery@GitHub", DisplayName: "Avery Quinn" }, "8": { LoginName: "x@y" } } };

  it("reads User[id].DisplayName for the login, matched as sign-in matches it", () => {
    expect(displayNameOf(status, "avery@github")).toBe("Avery Quinn");
  });

  it("is null for a user with no name, or no such user", () => {
    expect(displayNameOf(status, "x@y")).toBeNull();
    expect(displayNameOf(status, "nobody@z")).toBeNull();
  });
});

describe("a research pod's token (AFK-1007)", () => {
  const RESEARCH = "afkresearch.pod-token";
  const R = "0f7c0b1e-1111-4222-8333-444455556666";
  const hub: Lookups = {
    ...lookups,
    door: true,
    research: (hash) => (hash === hashToken(RESEARCH) ? R : null),
    researchInCell: (id, cellToken) => id === R && cellToken === "afkcell.c1",
  };
  const at = (method: string, path: string) => ({ ...hub, request: { method, path } });
  const machines = { [DOOR_HEADER]: "machines", [CELL_HEADER]: "afkcell.c1", authorization: `Bearer ${RESEARCH}` };

  it("reaches its own inbox and events, from its parent's cell, and reads as research", async () => {
    for (const route of ["inbox", "events"]) {
      expect(await whoIs(req(machines), null, at("POST", `/api/runner/${R}/${route}`))).toEqual({ ok: true, who: { kind: "research", researchId: R } });
    }
    expect(personOf({ kind: "research", researchId: R })).toBe(`research:${R}`);
  });

  it("reaches nothing else: no MCP, git, Mac jobs, boot, another pod's routes, or another cell", async () => {
    for (const [method, path] of [
      ["POST", `/api/runner/${R}/mcp/harness`],
      ["POST", `/api/runner/${R}/call`],
      ["POST", `/api/runner/${R}/hello`],
      ["GET", `/api/runner/${R}/inbox`],
      ["GET", "/git/afk/afk.git/info/refs"],
      ["POST", "/api/macs/jobs"],
      ["POST", "/api/runner/11111111-1111-4111-8111-111111111111/inbox"],
      ["GET", "/api/todos"],
    ]) {
      expect((await whoIs(req(machines), null, at(method, path))).ok, `${method} ${path}`).toBe(false);
    }
    expect((await whoIs(req({ ...machines, [CELL_HEADER]: "afkcell.c2" }), null, at("POST", `/api/runner/${R}/inbox`))).ok).toBe(false);
    expect((await whoIs(req({ ...machines, authorization: "Bearer afkresearch.guess" }), null, at("POST", `/api/runner/${R}/inbox`))).ok).toBe(false);
  });
});

describe("which channel a hub's side port opens (AFK-5085)", () => {
  const person = { kind: "person", person: { id: "p-1", name: "Ann" }, via: "door" } as const;
  const driver = { kind: "driver", host: "do-copy-abc.example.test" } as const;

  it("opens a person's every channel on a ticket minted for them alone", () => {
    for (const channel of ["live", "pty", "screen"]) expect(hubSidePortOpens(person, channel, "person:p-1")).toBe(true);
    expect(hubSidePortOpens(person, "live", "person:p-2")).toBe(false);
    expect(hubSidePortOpens(person, "live", null)).toBe(false);
  });

  it("opens a driver its board's live channel alone, on a ticket minted for that driver", () => {
    expect(hubSidePortOpens(driver, "live", "driver:do-copy-abc.example.test")).toBe(true);
    expect(hubSidePortOpens(driver, "pty", "driver:do-copy-abc.example.test")).toBe(false);
    expect(hubSidePortOpens(driver, "screen", "driver:do-copy-abc.example.test")).toBe(false);
    expect(hubSidePortOpens(driver, "live", "driver:other.example.test")).toBe(false);
    expect(hubSidePortOpens(driver, "live", "person:p-1")).toBe(false);
  });

  it("opens nothing for a machine", () => {
    expect(hubSidePortOpens({ kind: "runner", sessionId: "s-1" }, "live", "runner:s-1")).toBe(false);
  });
});

/**
 * Every press on the stage (AFK-12520): each of the six sitting routes is in
 * PERSON_ONLY_ROUTES and refuses, before it reads its body, every caller the
 * proxy names as no person. A person passes, and so does Proof session, which
 * the proxy names as a person on the five routes it lifts; feedback it never
 * lifts, so a proof's steps reach it as the machine they are.
 */
describe("the stage's presses, a person's alone (AFK-12520)", () => {
  const STAGE = ["answer", "end", "feedback", "finish", "message", "place"] as const;
  const HANDLERS = { answer: answerPress, end: endPress, feedback: feedbackPress, finish: finishPress, message: messagePress, place: placePress };
  const press = (route: (typeof STAGE)[number], headers: Record<string, string>) => {
    return HANDLERS[route](new Request("http://afk.test/x", { method: "POST", headers, body: "{}" }), { params: Promise.resolve({ id: "no-such-product" }) });
  };
  const refusal = /a person's press alone, never a session's, a driver's or a machine's/;
  const MACHINES: [string, Record<string, string>][] = [
    ["a runner's token", { [PERSON_HEADER]: personOf({ kind: "runner", sessionId: "s1" }) }],
    ["a copy's driver", { [PERSON_HEADER]: personOf({ kind: "driver", host: "do-copy.example.test" }) }],
    ["a Mac's token", { [PERSON_HEADER]: personOf({ kind: "mac", macId: "m1" }) }],
    ["a call no proxy named", {}],
  ];

  for (const route of STAGE) {
    it(`holds ${route} in PERSON_ONLY_ROUTES, refusing ${MACHINES.map(([w]) => w).join(", ")}, and letting a person through`, async () => {
      expect(PERSON_ONLY_ROUTES).toContain(`/api/products/[id]/sittings/${route}`);
      for (const [who, headers] of MACHINES) {
        const res = await press(route, headers);
        expect([route, who, res.status]).toEqual([route, who, 403]);
        expect(((await res.json()) as { error: string }).error).toMatch(refusal);
      }
      const res = await press(route, { [PERSON_HEADER]: personOf({ kind: "person", person: ME, via: "tailnet" }) });
      expect([route, res.status]).not.toEqual([route, 403]);
    });
  }

  it("lets Proof session's steps carrying a ref through every press but feedback", async () => {
    const steps = personOf({ kind: "driver", host: "stg.example.test", steps: true, session: "AFK-9601" });
    for (const route of STAGE) {
      const lifted = namesProofSession(`/api/products/p1/sittings/${route}`, "POST");
      expect([route, lifted]).toEqual([route, route !== "feedback"]);
      // The proxy names Proof session as a person where it lifts the route, and leaves the steps a machine where it doesn't.
      const headers: Record<string, string> = lifted ? { [PERSON_HEADER]: "person:proof-session", [PRESSED_BY_HEADER]: "AFK-9601" } : { [PERSON_HEADER]: steps };
      expect([route, (await press(route, headers)).status === 403]).toEqual([route, !lifted]);
    }
  });
});
