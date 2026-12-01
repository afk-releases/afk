import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import { PRODUCTS_ROOT, REAL_AFK_HOME, afkHome, isRealBoard, productSlug, productSlugAt, productWorkspacePath, repoDirName } from "./repo-path";
import { isProductSlug } from "./cells/names";

/**
 * Reading a product back off a path (AFK-320).
 *
 * The forward direction — a slug to a workspace — is exercised everywhere in
 * the app. This is the inverse, and it exists for the one question afk cannot
 * answer any other way: an eval run reports its cost from a shell that has no
 * session, and a terminal-drawer shell is given a cwd and nothing else.
 */
describe("the product a path is inside", () => {
  it("is the inverse of the workspace path", () => {
    expect(productSlugAt(productWorkspacePath("afk"))).toBe("afk");
  });

  it("reads through a repo directory and anything under it", () => {
    expect(productSlugAt(path.join(PRODUCTS_ROOT, "afk", "afk", "src", "lib"))).toBe("afk");
  });

  /* A worktree in a scratchpad, a clone of your own, the eval sandbox — all
     outside the root, and the caller records no product rather than one it
     guessed. */
  it("is null outside the products root", () => {
    expect(productSlugAt("/private/tmp/somewhere/afk")).toBeNull();
    expect(productSlugAt(path.dirname(PRODUCTS_ROOT))).toBeNull();
  });

  /* The root itself names no product: it is the container of all of them. */
  it("is null at the root", () => {
    expect(productSlugAt(PRODUCTS_ROOT)).toBeNull();
  });

  /* The slug is a path segment, so a path that walks out of the root and back
     in must not be read as whatever segment it lands on. Resolved first,
     which is what makes that impossible rather than merely unlikely. */
  it("resolves before it reads, so `..` cannot forge a slug", () => {
    expect(productSlugAt(path.join(PRODUCTS_ROOT, "afk", "..", "..", "products", "other"))).toBe(
      "other",
    );
    expect(productSlugAt(path.join(PRODUCTS_ROOT, "..", "releases", "afk"))).toBeNull();
  });
});

/**
 * A product's slug is the name a cell is told and asks by (AFK-10741), so it
 * keeps to a cell's grammar where a repo's directory need not.
 */
describe("a product's slug", () => {
  it("turns dots and underscores into hyphens a cell takes", () => {
    expect(productSlug("matrix v1.36.4")).toBe("matrix-v1-36-4");
    expect(productSlug("My_App")).toBe("my-app");
    expect(repoDirName("matrix v1.36.4")).toBe("matrix-v1.36.4");
  });

  it("keeps to 63 characters, with no hyphen at either end", () => {
    expect(productSlug("." + "x".repeat(62) + " .tail")).toBe("x".repeat(62));
    expect(productSlug("...")).toBe("app");
    for (const name of ["matrix v1.36.4", "-lead", "Ünïcode café", "a".repeat(200), "...", "x_y.z"]) expect(isProductSlug(productSlug(name))).toBe(true);
  });
});

/**
 * The real home is the real board's alone (AFK-884). A scratch server's
 * sweeps judge the files under its home against its store, so a fresh store
 * paired with the real `~/.afk` reads every real session's leftovers as
 * orphans — AFK-843's server deleted a real simulator set exactly so.
 */
/**
 * Which instance is the real board (AFK-1930). The hub chart says so outright
 * with `AFK_REAL_BOARD`; the M5's board, run with no chart, sets nothing
 * and is known by its store's address until the cutover removes that.
 */
describe("the real board", () => {
  const M5_DB = "postgres://afk@127.0.0.1:5442/afk";
  const HUB_DB = "postgres://afk@afk-pg-rw.afk-hub.svc:5432/afk?search_path=board";

  it("is what AFK_REAL_BOARD says, whatever the store", () => {
    expect(isRealBoard(HUB_DB, "true")).toBe(true);
    expect(isRealBoard(HUB_DB, "1")).toBe(true);
    expect(isRealBoard(M5_DB, "false")).toBe(false);
    expect(isRealBoard(M5_DB, "0")).toBe(false);
    expect(isRealBoard(undefined, "true")).toBe(true);
  });

  it("refuses a value it cannot read rather than guess", () => {
    expect(() => isRealBoard(M5_DB, "yes")).toThrow(/AFK_REAL_BOARD/);
  });

  it("falls back to the M5's address where the value is unset or empty", () => {
    for (const flag of [undefined, ""]) {
      expect(isRealBoard(M5_DB, flag)).toBe(true);
      expect(isRealBoard("postgresql://afk@localhost:5442/afk", flag)).toBe(true);
      expect(isRealBoard(HUB_DB, flag)).toBe(false);
      expect(isRealBoard("postgres://afk@127.0.0.1:5442/afk?search_path=tier_2351", flag)).toBe(false);
      expect(isRealBoard("postgres://afk_tier@127.0.0.1:5442/afk_tier", flag)).toBe(false);
      expect(isRealBoard("pglite:/work/board", flag)).toBe(false);
      expect(isRealBoard(undefined, flag)).toBe(false);
    }
  });

  it("reads AFK_REAL_BOARD from the environment by default", () => {
    vi.stubEnv("AFK_REAL_BOARD", "true");
    try {
      expect(isRealBoard(HUB_DB)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("afk's home", () => {
  const REAL_DB = "postgres://afk@127.0.0.1:5442/afk";
  const cwd = "/work/clone";
  const under = (p: string, root: string) => path.resolve(p) === root || path.resolve(p).startsWith(root + path.sep);

  it("is the real ~/.afk for the real board, and only for it", () => {
    expect(afkHome({ HARNESS_DB: REAL_DB }, cwd)).toBe(REAL_AFK_HOME);
  });

  it("is a home beside its own database for any other store left unconfigured", () => {
    expect(afkHome({}, cwd)).toBe("/work/clone/.afk-dev-home");
    expect(afkHome({ HARNESS_DB: "pglite:/work/copy/board" }, cwd)).toBe("/work/copy/.afk-dev-home");
    expect(afkHome({ HARNESS_DB: "pglite:" }, cwd)).toBe("/work/clone/.afk-dev-home");
    expect(afkHome({ HARNESS_DB: "postgres://afk@127.0.0.1:5442/afk?search_path=tier_2351" }, cwd)).toBe(
      "/work/clone/.afk-dev-home",
    );
    expect(afkHome({ HARNESS_DB: "postgres://afk@127.0.0.1:5442/afk_tier" }, cwd)).toBe("/work/clone/.afk-dev-home");
    expect(afkHome({ VITEST: "true" }, cwd)).toBe(path.join(tmpdir(), "afk-test-home"));
  });

  /* A hub's chart always sets AFK_HOME, and says whether it is the real
     board; the real home stays the M5's alone. */
  it("is the chart's AFK_HOME on a hub, the real board's included", () => {
    const hub = { AFK_HOME: "/data/afk", HARNESS_DB: "postgres://afk@afk-pg-rw:5432/afk?search_path=board" };
    expect(afkHome({ ...hub, AFK_REAL_BOARD: "true" }, cwd)).toBe("/data/afk");
    expect(afkHome({ ...hub, AFK_REAL_BOARD: "false" }, cwd)).toBe("/data/afk");
    expect(() => afkHome({ AFK_HOME: REAL_AFK_HOME, HARNESS_DB: REAL_DB, AFK_REAL_BOARD: "false" }, cwd)).toThrow(
      /not the real board/,
    );
  });

  it("is AFK_HOME where one is given", () => {
    expect(afkHome({ AFK_HOME: "/scratch/home" }, cwd)).toBe("/scratch/home");
    expect(afkHome({ AFK_HOME: REAL_AFK_HOME, HARNESS_DB: REAL_DB }, cwd)).toBe(REAL_AFK_HOME);
    expect(afkHome({ AFK_HOME: "/data/afk", HARNESS_DB: "postgres://afk@afk-pg:5432/afk" }, cwd)).toBe("/data/afk");
  });

  it("refuses the real home to a store that is not the real board", () => {
    expect(() => afkHome({ AFK_HOME: REAL_AFK_HOME }, cwd)).toThrow(/not the real board/);
    expect(() => afkHome({ AFK_HOME: REAL_AFK_HOME + "/", HARNESS_DB: "pglite:/work/clone/afk.dev" }, cwd)).toThrow();
    expect(() =>
      afkHome({ AFK_HOME: REAL_AFK_HOME, HARNESS_DB: "postgres://afk@127.0.0.1:5442/afk?search_path=x" }, cwd),
    ).toThrow();
  });

  /* `next build` and the suite open PGlite in memory; neither sweeps. */
  it("lets a build or a test name the real home", () => {
    expect(afkHome({ AFK_HOME: REAL_AFK_HOME, HARNESS_DB: "pglite:" }, cwd)).toBe(REAL_AFK_HOME);
  });

  describe("a scratch server started with no AFK_HOME", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    /* The module as a scratch `next dev` loads it: no AFK_HOME, no
       HARNESS_DB, and not under the suite, so none of the roots takes its
       test directory. Every root a sweep reads is outside the real home,
       and so is every folder it writes a secret to (AFK-1224); the default
       account's token stays pinned there on purpose. */
    it("puts every root its sweeps read outside the real ~/.afk", async () => {
      vi.stubEnv("AFK_HOME", undefined);
      vi.stubEnv("HARNESS_DB", undefined);
      vi.stubEnv("AFK_SECRETS_DIR", undefined);
      vi.stubEnv("VITEST", "");
      vi.resetModules();
      const paths = await import("./repo-path");
      const pinned = new Set(["ACCOUNTS_DIR", "DEFAULT_ACCOUNT_TOKEN_PATH", "REAL_AFK_HOME"]);
      const roots = Object.entries(paths).filter(
        (e): e is [string, string] => typeof e[1] === "string" && !pinned.has(e[0]),
      );
      expect(roots.map(([name]) => name)).toEqual(
        expect.arrayContaining(["AFK_HOME", "SIMS_ROOT", "PRODUCTS_ROOT", "CREDENTIALS_DIR", "SECRETS_DIR"]),
      );
      for (const [name, root] of roots) expect([name, under(root, paths.REAL_AFK_HOME)]).toEqual([name, false]);
      expect(paths.AFK_HOME).toBe(path.join(process.cwd(), ".afk-dev-home"));
    });

    /* A tier's or a scratch server's new account keeps its key in its own
       home, which goes with it (AFK-1054); the M5's real board's is that
       same ~/.afk/accounts, and the default it spawns on stays pinned. */
    it("keeps a new account's key under its own home", async () => {
      vi.stubEnv("AFK_HOME", "/scratch/tier");
      vi.stubEnv("HARNESS_DB", "postgres://afk_tier@127.0.0.1:5442/afk_tier?search_path=tier_2351");
      vi.stubEnv("VITEST", "");
      vi.resetModules();
      const paths = await import("./repo-path");
      expect(paths.newAccountsDir()).toBe("/scratch/tier/accounts");
      expect(paths.DEFAULT_ACCOUNT_TOKEN_PATH).toBe(path.join(REAL_AFK_HOME, "accounts", "probe.token"));

      vi.stubEnv("AFK_HOME", undefined);
      vi.stubEnv("HARNESS_DB", REAL_DB);
      vi.resetModules();
      const board = await import("./repo-path");
      expect(board.newAccountsDir()).toBe(board.ACCOUNTS_DIR);
    });

    /* The real board restored onto a hub (AFK-1930): HOME is /data/home, whose
       ~/.afk/accounts the chart mounts read-only with the default account, so
       a new account's key, a credential file and afk's secrets go under the
       chart's AFK_HOME, as the fixture hub's do. */
    it("keeps the real board's new secrets under the hub's AFK_HOME", async () => {
      vi.stubEnv("AFK_HOME", "/data/afk");
      vi.stubEnv("HARNESS_DB", "postgres://afk@afk-pg-rw:5432/afk?search_path=board");
      vi.stubEnv("AFK_REAL_BOARD", "true");
      vi.stubEnv("AFK_SECRETS_DIR", undefined);
      vi.stubEnv("VITEST", "");
      vi.resetModules();
      const hub = await import("./repo-path");
      expect(hub.isRealBoard()).toBe(true);
      expect(hub.newAccountsDir()).toBe("/data/afk/accounts");
      expect(hub.CREDENTIALS_DIR).toBe("/data/afk/credentials");
      expect(hub.SECRETS_DIR).toBe("/data/afk/secrets");
    });

    /* A test copy's credential files, a no-session call's helper files, a
       delivery secret held as a file and the build-secret key all go under
       its own home (AFK-1224); the real board's stay in ~/.afk, and an
       explicit AFK_SECRETS_DIR (the hub's volume) is used as given. */
    it("keeps a test copy's credentials and secrets under its own home", async () => {
      vi.stubEnv("AFK_HOME", "/scratch/tier");
      vi.stubEnv("HARNESS_DB", "postgres://afk_tier@127.0.0.1:5442/afk_tier?search_path=tier_2351");
      vi.stubEnv("AFK_SECRETS_DIR", undefined);
      vi.stubEnv("VITEST", "");
      vi.resetModules();
      const copy = await import("./repo-path");
      expect(copy.CREDENTIALS_DIR).toBe("/scratch/tier/credentials");
      expect(copy.SECRETS_DIR).toBe("/scratch/tier/secrets");
      const { accountHelperDir } = await import("./account-token");
      const { deliverySecretRef } = await import("./delivery/secrets");
      expect(accountHelperDir({ id: "acct-1" } as Parameters<typeof accountHelperDir>[0])).toBe(
        "/scratch/tier/secrets/account-helpers/acct-1",
      );
      vi.stubEnv("AFK_OPENBAO", undefined);
      expect(deliverySecretRef("personal", "argocd-deliver")).toBe("/scratch/tier/secrets/delivery/personal/argocd-deliver.json");

      vi.stubEnv("AFK_HOME", undefined);
      vi.stubEnv("HARNESS_DB", REAL_DB);
      vi.resetModules();
      const board = await import("./repo-path");
      expect(board.CREDENTIALS_DIR).toBe(path.join(REAL_AFK_HOME, "credentials"));
      expect(board.SECRETS_DIR).toBe(path.join(REAL_AFK_HOME, "secrets"));

      vi.stubEnv("AFK_HOME", "/data/afk");
      vi.stubEnv("HARNESS_DB", "postgres://afk@afk-pg-rw:5432/afk");
      vi.stubEnv("AFK_SECRETS_DIR", "/data/secrets");
      vi.resetModules();
      const hub = await import("./repo-path");
      expect(hub.SECRETS_DIR).toBe("/data/secrets");
    });
  });
});
