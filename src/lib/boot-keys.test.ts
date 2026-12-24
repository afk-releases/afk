import { describe, expect, it, vi } from "vitest";

/** A readFile a test holds, as a new leader's cold volume would; and node:fs's sync calls, which a test can make throw. */
const cold = vi.hoisted(() => {
  // A home of this file's own, where a files board's issuer key is made.
  process.env.AFK_HOME = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "afk-boot-keys-"));
  process.env.AFK_ISSUER = "https://issuer.example.test/board";
  return { hold: null as null | { entered: () => void; release: Promise<void> }, noSync: false };
});
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    const hold = cold.hold;
    if (hold) {
      hold.entered();
      await hold.release;
    }
    return real.readFile(...args);
  }) as typeof real.readFile;
  return { ...real, default: { ...real, readFile }, readFile };
});
vi.mock("node:fs", async (actual) => {
  const real = await actual<typeof import("node:fs")>();
  const guarded = <F extends (...args: never[]) => unknown>(name: string, f: F) =>
    ((...args: Parameters<F>) => {
      if (cold.noSync) throw new Error(`${name} on the thread`);
      return f(...args);
    }) as unknown as F;
  const sync = {
    chmodSync: guarded("chmodSync", real.chmodSync),
    existsSync: guarded("existsSync", real.existsSync),
    mkdirSync: guarded("mkdirSync", real.mkdirSync),
    readFileSync: guarded("readFileSync", real.readFileSync),
    writeFileSync: guarded("writeFileSync", real.writeFileSync),
  };
  return { ...real, default: { ...real, ...sync }, ...sync };
});

const { statSync } = await import("node:fs");
const { loadDesignKey, mintDesignToken, readDesignToken } = await import("./design-links");
const { issuerJwks, keyFile, loadIssuerFileKey, mintAccountToken } = await import("./account-issuer");

/** Holds every readFile until `release` is called; `entered` settles when the first starts. */
function holdVolume() {
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    cold.hold = { entered: () => resolve(), release: new Promise<void>((r) => (release = r)) };
  });
  return { entered, release: () => ((cold.hold = null), release()) };
}

/** Runs `check` with every sync node:fs call the code makes throwing: what a mint after a load must never need. */
function onTheThread<T>(check: () => T): T {
  cold.noSync = true;
  try {
    return check();
  } finally {
    cold.noSync = false;
  }
}

const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

/** Loads with the volume holding its reads, and says whether a timer fired meanwhile. */
async function loadHeld(load: () => Promise<void>): Promise<boolean> {
  const hold = holdVolume();
  let loaded = false;
  const loading = load().then(() => (loaded = true));
  await hold.entered;
  const free = await timerFires(() => loaded);
  hold.release();
  await loading;
  return free;
}

describe("the keys under afk's home a request signs with, read before a server leads (AFK-15076)", () => {
  it("reads the design links' key off the thread, then mints and reads a link with no node:fs call", async () => {
    expect(await loadHeld(loadDesignKey)).toBe(true);
    onTheThread(() => {
      const token = mintDesignToken({ designId: "d1", version: 2, expires: Date.now() + 60_000 });
      expect(readDesignToken(token)?.designId).toBe("d1");
    });
  });

  it("makes and reads a files board's issuer key off the thread, then mints with no node:fs call", async () => {
    expect(await loadHeld(loadIssuerFileKey)).toBe(true);
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    onTheThread(() => {
      const { token } = mintAccountToken("acc-1", "sts.amazonaws.com");
      expect(token.split(".")).toHaveLength(3);
      expect(issuerJwks().keys).toHaveLength(1);
    });
  });

  it("holds one design key and one issuer key for every copy of their modules, as the server's bundles each load them", async () => {
    vi.resetModules();
    const links = await import("./design-links");
    const issuer = await import("./account-issuer");
    await Promise.all([links.loadDesignKey(), issuer.loadIssuerFileKey()]);
    vi.resetModules();
    const otherLinks = await import("./design-links");
    const otherIssuer = await import("./account-issuer");
    onTheThread(() => {
      const token = links.mintDesignToken({ designId: "d2", version: 1, expires: Date.now() + 60_000 });
      expect(otherLinks.readDesignToken(token)?.designId).toBe("d2");
      expect(otherIssuer.issuerJwks()).toEqual(issuer.issuerJwks());
    });
  });
});
