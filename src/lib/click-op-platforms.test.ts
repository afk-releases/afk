import { describe, expect, it } from "vitest";
import { allowedOrigins, BROWSER_PLATFORMS, CLICK_OP_PLATFORMS, CLICK_OPS_ON_FACTS, declarationProblem, driverHosts, hostName, inspectRules, platformChangeWhat, platformNamed, platformsHere, readsAccount, servesStandIn, standInPlatform, type ClickOpPlatform, type PlatformSpec } from "./click-op-platforms";

/*
 * AFK-10220, criteria 5, 6 and 18: the platforms click ops reach, seeded
 * from the sign-in spike's table (AFK-10218), each with its hosts, the page
 * afk reads its account from and its sign-out; a click op adds only hosts
 * of its own, never an afk board's; and a copy's stand-in on the list only
 * where this afk is a copy.
 */
describe("the platforms click ops reach (AFK-10220)", () => {
  it("are the spike's GitHub, Vercel, AWS and Azure, with their hosts, and not Atlassian", () => {
    expect(CLICK_OP_PLATFORMS.map((p) => p.name)).toEqual(["GitHub", "Vercel", "AWS", "Azure"]);
    const github = platformNamed("github", CLICK_OP_PLATFORMS)!;
    expect(github.hosts).toEqual(["github.com", "github.githubassets.com", "avatars.githubusercontent.com"]);
    expect(github.account).toEqual({ url: "https://github.com/settings/profile", read: { kind: "meta", name: "user-login" } });
    expect(github.signOut?.url).toBe("https://github.com/logout");
    expect(platformNamed("Vercel", CLICK_OP_PLATFORMS)!.hosts).toEqual(["vercel.com", "assets.vercel.com"]);
    expect(platformNamed("Azure", CLICK_OP_PLATFORMS)!.hosts).toContain("login.microsoftonline.com");
    expect(platformNamed("Azure", CLICK_OP_PLATFORMS)!.hosts).not.toContain("management.azure.com");
    expect(platformNamed("AWS", CLICK_OP_PLATFORMS)!.hosts).toEqual([]);
    expect(platformNamed("Atlassian", CLICK_OP_PLATFORMS)).toBeNull();
  });

  it("offer afk's browser, and the briefs, only the platforms whose signed-in account afk reads (AFK-11783)", () => {
    const read = CLICK_OP_PLATFORMS.filter((p) => p.account !== null).map((p) => p.name);
    expect(BROWSER_PLATFORMS.map((p) => p.name)).toEqual(read);
    expect(CLICK_OPS_ON_FACTS.platforms).toEqual(read);
    expect(platformsHere("https://hub.example.test", {}).map((p) => p.name)).toEqual(read);
    expect(platformsHere("https://do-copy-x.example.test", { AFK_TIER: "1" }).every(readsAccount)).toBe(true);
    // AWS and Azure stay afk's built-ins, out of its browser until afk reads their accounts.
    expect(read).toEqual(["GitHub", "Vercel"]);
    for (const name of ["AWS", "Azure"]) {
      expect(readsAccount(platformNamed(name, CLICK_OP_PLATFORMS)!)).toBe(false);
      expect(platformNamed(name, platformsHere("https://hub.example.test", {}))).toBeNull();
    }
  });

  it("hold a copy's stand-in only where this afk is a copy", () => {
    expect(platformsHere("https://do-copy-x.example.test", { AFK_TIER: "1" }).map((p) => p.name)).toContain("Stand-in");
    expect(platformsHere("https://hub.example.test", {}).map((p) => p.name)).not.toContain("Stand-in");
    expect(platformsHere(null, { AFK_TIER: "1" }).map((p) => p.name)).not.toContain("Stand-in");
    // A full copy's hub says so with the chart's standIns (AFK-10899), and nothing else turns it on.
    expect(platformsHere("https://afk.localhost", { AFK_STAND_INS: "1" }).map((p) => p.name)).toContain("Stand-in");
    for (const env of [{ AFK_TIER: "0" }, { AFK_STAND_INS: "true" }, { AFK_REAL_BOARD: "false", AFK_HUB: "1" }, { AFK_TIER: "1 " }])
      expect([env, platformsHere("https://hub.example.test", env).map((p) => p.name)]).toEqual([env, expect.not.arrayContaining(["Stand-in"])]);
    expect(servesStandIn({ AFK_TIER: "1" })).toBe(true);
    expect(servesStandIn({ AFK_STAND_INS: "1" })).toBe(true);
    expect(servesStandIn({})).toBe(false);
    const standIn = standInPlatform("https://do-copy-x.example.test/");
    expect(standIn).toMatchObject({ hosts: ["do-copy-x.example.test"], signIn: "https://do-copy-x.example.test/stand-in/sign-in" });
  });

  it("hold the stand-in's pages at the door's origin a full copy's chart names, which the cell's gateway reaches (AFK-12263)", () => {
    const board = "https://copy.example.test:9443";
    const door = "https://copy.example.test";
    const standIn = platformNamed("Stand-in", platformsHere(board, { AFK_STAND_INS: "1", AFK_STAND_IN_RUN_ORIGIN: door }))!;
    expect(standIn).toMatchObject({ hosts: ["copy.example.test"], signIn: `${door}/stand-in/sign-in`, account: { url: `${door}/stand-in/account` }, signOut: { url: `${door}/stand-in/sign-out` }, standIn: { origin: door } });
    // Without one, the board's own origin; with one off the board's host, no stand-in at all, as a declared one's.
    expect(platformNamed("Stand-in", platformsHere(board, { AFK_STAND_INS: "1" }))?.signIn).toBe(`${board}/stand-in/sign-in`);
    expect(platformNamed("Stand-in", platformsHere(board, { AFK_STAND_INS: "1", AFK_STAND_IN_RUN_ORIGIN: "https://elsewhere.example.test" }))).toBeNull();
    expect(platformNamed("Stand-in", platformsHere(board, { AFK_STAND_IN_RUN_ORIGIN: door }))).toBeNull();
  });

  it("let a click op add hosts of its own, but never an afk board's, nor anything but a host name", () => {
    const github = platformNamed("GitHub", CLICK_OP_PLATFORMS)!;
    expect(driverHosts(github, ["objects.githubusercontent.com", "GitHub.com"], ["hub.example.test"])).toEqual({ hosts: [...github.hosts, "objects.githubusercontent.com"] });
    expect(driverHosts(github, ["hub.example.test"], ["hub.example.test"])).toEqual({ refused: "hub.example.test is an afk board's own host, which no click op's browser reaches" });
    for (const bad of ["https://github.com", "*.github.com", "github.com:8443", "github.com/x"]) expect("refused" in driverHosts(github, [bad], []), bad).toBe(true);
    // Only a copy's stand-in is its own board's host.
    const standIn = standInPlatform("https://do-copy-x.example.test");
    expect(driverHosts(standIn, [], ["do-copy-x.example.test"])).toEqual({ hosts: ["do-copy-x.example.test"] });
    expect(hostName(" Vercel.COM. ")).toBe("vercel.com");
  });

  it("give the browser one origin per host, the stand-in's on its own scheme and port", () => {
    expect(allowedOrigins(platformNamed("GitHub", CLICK_OP_PLATFORMS)!, ["github.com"])).toEqual(["https://github.com"]);
    const local = standInPlatform("http://127.0.0.1:2391");
    expect(allowedOrigins(local, local.hosts)).toEqual(["http://127.0.0.1:2391"]);
  });
});

/* AFK-11816: a platform a product or its client declares, checked by afk's code before any hold. */
describe("a declared platform (AFK-11816)", () => {
  const SPEC: PlatformSpec = {
    signIn: "https://tickets.example.test/sign-in",
    account: { url: "https://tickets.example.test/me", read: { kind: "json", path: ["user", "login"] } },
    signOut: { url: "https://tickets.example.test/sign-out" },
    hosts: [{ host: "tickets.example.test", kind: "own" }, { host: "auth.example.test", kind: "sign_in" }],
  };
  const real = { afkHosts: ["hub.example.test"], standInOrigin: null };

  it("takes a well-formed declaration, and refuses each shape part 1 lists", () => {
    expect(declarationProblem("Fixture tickets", SPEC, real)).toBeNull();
    const bad: [string, string, PlatformSpec][] = [
      ["Vercel", "a built-in's name", SPEC],
      ["Stand-in", "the stand-in's name", SPEC],
      ["Fixture tickets", "an afk board's host", { ...SPEC, hosts: [...SPEC.hosts, { host: "hub.example.test", kind: "asset" }] }],
      ["Fixture tickets", "a host twice", { ...SPEC, hosts: [...SPEC.hosts, { host: "Tickets.example.test", kind: "asset" }] }],
      ["Fixture tickets", "an inspected path that is no prefix", { ...SPEC, hosts: [...SPEC.hosts, { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET"], paths: ["recaptcha"] } }] }],
      ["Fixture tickets", "a sign-out on a port", { ...SPEC, signOut: { url: "https://tickets.example.test:8443/out" } }],
      ["Fixture tickets", "a sign-in with a user in it", { ...SPEC, signIn: "https://me:pw@tickets.example.test/" }],
      ["Fixture tickets", "a JSON path of nothing", { ...SPEC, account: { ...SPEC.account, read: { kind: "json", path: [] } } }],
    ];
    for (const [name, what, spec] of bad) expect(declarationProblem(name, spec, real), what).not.toBeNull();
  });

  it("lists afk's own first, then the declared, then a copy's stand-in", () => {
    const declared = { name: "Fixture tickets", hosts: ["tickets.example.test"], signIn: SPEC.signIn, account: SPEC.account, signOut: SPEC.signOut } as ClickOpPlatform;
    expect(platformsHere("https://copy.example.test", { AFK_TIER: "1" }, [declared]).map((p) => p.name)).toEqual(["GitHub", "Vercel", "Fixture tickets", "Stand-in"]);
  });

  it("words its rules and its change as the gateway and the hold take them", () => {
    expect(inspectRules({ methods: ["GET", "POST"], paths: ["/recaptcha/", "/a.b"] })).toEqual([
      { methods: ["GET", "POST"], path: "^/recaptcha/.*" },
      { methods: ["GET", "POST"], path: "^/a\\.b.*" },
    ]);
    expect(platformChangeWhat("change", "Fixture tickets", "Acme")).toBe("Change Fixture tickets, a click-op platform of Acme");
  });
});

