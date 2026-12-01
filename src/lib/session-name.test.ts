import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clientSessionName,
  currentName,
  formerScope,
  instanceScope,
  peerJob,
  PROBE_SESSION_NAME,
  productPeerPrefix,
  productSessionName,
  withinScope,
} from "./session-name";

/* The whole point of the scheme is that one session can decide, exactly,
   whether another is its own. These tests are about that decision — not
   about the spelling of any particular name. */
describe("naming a session for its peers", () => {
  it("leads with the product's slug, then its job, then which one", () => {
    expect(productSessionName("afk", "do", "AFK-34")).toBe("afk/do/AFK-34");
    expect(productSessionName("afk", "chat", "AFK-34")).toBe("afk/chat/AFK-34");
    expect(productSessionName("afk", "explore", "product")).toBe("afk/explore/product");
  });

  /* The reason for the separator, and the bug it exists to prevent. A slug
     is sanitised to [a-z0-9._-], so one slug can be a prefix of another and
     hyphens are ordinary inside them — `afk-web` would answer to a rule of
     "starts with afk-". `/` cannot occur in a slug at all, so the first
     segment is a whole token and the test is equality. */
  it("keeps one product's sessions out of another's, prefix or not", () => {
    const mine = productPeerPrefix("afk");
    expect(productSessionName("afk", "do", "AFK-34").startsWith(mine)).toBe(true);
    expect(productSessionName("afk-web", "do", "AFKW-2").startsWith(mine)).toBe(false);
    expect(productSessionName("afk.old", "do", "AFKO-1").startsWith(mine)).toBe(false);
  });

  /* The ambiguity this replaced: unnamed, every session standing outside a
     ready workspace stands in ~/.afk and the CLI calls it `afk-<hex>` —
     which is what a session on the product slugged `afk` is called too. No
     assigned name collides with that shape, because none of them can
     contain a `/` by accident. */
  it("cannot be confused with a name the CLI derived from a directory", () => {
    const cwdDerived = ["afk-02", "afk-54", "acme-shop-18"];
    for (const name of cwdDerived) {
      expect(name.startsWith(productPeerPrefix("afk"))).toBe(false);
    }
  });

  /* A client session is not a product session, and must not read as one.
     The first segment is the constant, not the client's name — the name is
     the second segment, where nothing compares it to anything. */
  it("puts client sessions in a scope no product slug shares", () => {
    expect(clientSessionName("Personal")).toBe("client/personal");
    expect(clientSessionName("Acme Widgets Ltd")).toBe("client/acme-widgets-ltd");
    expect(clientSessionName("Personal").startsWith(productPeerPrefix("afk"))).toBe(false);
  });

  /* AFK-174. Once an exploration carries a ref, that is what it is — on a
     product as on a client — and one from before refs keeps today's name. */
  it("names an exploration by its own ref, and an old one as before", () => {
    expect(productSessionName("afk", "explore", "AFK-174")).toBe("afk/explore/AFK-174");
    expect(clientSessionName("Personal", "OWN-12")).toBe("client/OWN-12");
    expect(clientSessionName("Personal", null)).toBe("client/personal");
    expect(clientSessionName("Personal", "OWN-12").startsWith(productPeerPrefix("afk"))).toBe(false);
  });

  /* The catalogue probe is a real process ListAgents can catch mid-life.
     Unnamed it stands in ~/.afk and appears as one more `afk-xx`, which is
     exactly the shape a session on this product answers to. */
  /* AFK-416. The job is what a peer routes by — a Do's landing goes to the
     sessions that build, not to every exploration — so it has to be a whole
     segment a prefix test can stop at, and the instance tag stays outside
     the slug rather than between it and the job. */
  it("tells a building session from a designing one by a prefix", () => {
    const builds = [productSessionName("afk", "do", "AFK-387")];
    const designs = [
      productSessionName("afk", "explore", "AFK-174"),
      productSessionName("afk", "pass", "AFK-397"),
      productSessionName("afk", "role", "SHOP-152"),
    ];
    const builders = ["afk/do/"];
    for (const name of builds) expect(builders.some((p) => name.startsWith(p))).toBe(true);
    for (const name of designs) expect(builders.some((p) => name.startsWith(p))).toBe(false);
  });

  it("reads a session's job off its row", () => {
    expect(peerJob("todo", "do")).toBe("do");
    expect(peerJob("todo", null)).toBe("do");
    expect(peerJob("todo", "chat")).toBe("chat");
    expect(peerJob("product", null)).toBe("explore");
    expect(peerJob("product", "architecture")).toBe("pass");
    expect(peerJob("product", "ux")).toBe("pass");
    expect(peerJob("product", "product_manager")).toBe("role");
    expect(peerJob("product", "ops_manager")).toBe("role");
  });

  it("names the catalogue probe out of this product's scope", () => {
    expect(PROBE_SESSION_NAME.startsWith(productPeerPrefix("afk"))).toBe(false);
    expect(PROBE_SESSION_NAME).toContain("/");
  });
});

/* AFK-387. ListAgents is machine-wide, so a scratch dev server's sessions
   share one registry with the real board's. A product on a scratch server
   (above all on a copy of the real board) has the real slug, so only a tag
   for the instance keeps a scratch session from announcing to real peers. */
describe("naming a session for the afk that spawned it", () => {
  afterEach(() => vi.unstubAllEnvs());

  const realBoard = "postgres://afk@127.0.0.1:5442/afk";

  it("leaves the real board's names bare", () => {
    vi.stubEnv("HARNESS_DB", realBoard);
    vi.stubEnv("PORT", "2350");
    expect(instanceScope()).toBe("");
    expect(productSessionName("afk", "do", "AFK-34")).toBe("afk/do/AFK-34");
    expect(productPeerPrefix("afk")).toBe("afk/");
  });

  it("tags the integration tier's Postgres board", () => {
    vi.stubEnv("HARNESS_DB", "postgres://afk_tier:pw@127.0.0.1:5442/afk_tier?search_path=tier_2351");
    vi.stubEnv("PORT", "2351");
    expect(productPeerPrefix("afk")).toBe("dev-2351/afk/");
  });

  it("tags every other store's sessions with the port it serves", () => {
    vi.stubEnv("HARNESS_DB", "pglite:/private/tmp/scratch/afk-copy");
    vi.stubEnv("PORT", "2393");
    expect(productSessionName("afk", "do", "AFK-34")).toBe("dev-2393/afk/do/AFK-34");
    expect(productPeerPrefix("afk")).toBe("dev-2393/afk/");
    expect(clientSessionName("Personal", "OWN-12")).toBe("dev-2393/client/OWN-12");
  });

  it("tags an unconfigured dev server, which opens a store in memory", () => {
    vi.stubEnv("HARNESS_DB", undefined);
    vi.stubEnv("PORT", "2351");
    expect(productPeerPrefix("afk")).toBe("dev-2351/afk/");
  });

  it("still tags an instance that cannot say its port", () => {
    vi.stubEnv("HARNESS_DB", "pglite:/private/tmp/scratch/verify");
    vi.stubEnv("PORT", undefined);
    expect(productPeerPrefix("afk")).toBe("dev/afk/");
  });

  /* The decision the tag exists for, made both ways round. */
  it("keeps a scratch session and a real one out of each other's peers", () => {
    vi.stubEnv("HARNESS_DB", "pglite:/private/tmp/scratch/afk-copy");
    vi.stubEnv("PORT", "2393");
    const scratch = { name: productSessionName("afk", "do", "AFK-34"), peers: productPeerPrefix("afk") };
    vi.stubEnv("HARNESS_DB", realBoard);
    const real = { name: productSessionName("afk", "do", "AFK-35"), peers: productPeerPrefix("afk") };
    expect(real.name.startsWith(scratch.peers)).toBe(false);
    expect(scratch.name.startsWith(real.peers)).toBe(false);
  });

  it("leaves an in-memory store named outright bare: tests, the build and the eval generator", () => {
    vi.stubEnv("HARNESS_DB", "pglite:");
    vi.stubEnv("PORT", "2393");
    expect(instanceScope()).toBe("");
  });
});

/* AFK-10249. The local sample's hub ran as a fixture board, its names
   carrying `dev-2350/`, and then becomes the real board: a session adopted
   across that keeps the names its CLI was given, and stored messages keep
   who sent them. The real board reads its own former scope as its own, and
   no other instance's. */
describe("names from before a hub became the real board", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads the hub's own former scope as its own, and a scratch server's as another's", () => {
    vi.stubEnv("HARNESS_DB", "postgres://afk@afk-pg-rw.afk.svc:5432/afk?search_path=public");
    vi.stubEnv("AFK_REAL_BOARD", "true");
    vi.stubEnv("PORT", "2350");
    expect(formerScope()).toBe("dev-2350/");
    expect(currentName("dev-2350/afk/do/AFK-34")).toBe("afk/do/AFK-34");
    expect(withinScope("dev-2350/afk/role/AFK-5 [a1b2c3]")).toBe("afk/role/AFK-5 [a1b2c3]");
    expect(withinScope("afk/do/AFK-34")).toBe("afk/do/AFK-34");
    expect(currentName("dev-2393/afk/do/AFK-34")).toBe("dev-2393/afk/do/AFK-34");
  });

  it("keeps a fixture board's names as they are, and reads only its own scope", () => {
    vi.stubEnv("HARNESS_DB", "postgres://afk@afk-pg-rw.afk.svc:5432/afk?search_path=public");
    vi.stubEnv("AFK_REAL_BOARD", "false");
    vi.stubEnv("PORT", "2350");
    expect(formerScope()).toBeNull();
    expect(currentName("dev-2350/afk/do/AFK-34")).toBe("dev-2350/afk/do/AFK-34");
    expect(withinScope("dev-2350/afk/do/AFK-34")).toBe("afk/do/AFK-34");
    expect(withinScope("afk/do/AFK-34")).toBeNull();
  });

  it("has no former scope for the suite's stores", () => {
    vi.stubEnv("HARNESS_DB", "pglite:");
    vi.stubEnv("PORT", "2350");
    expect(formerScope()).toBeNull();
  });
});
