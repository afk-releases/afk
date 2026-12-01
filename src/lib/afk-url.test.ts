import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { afkOrigin } from "./afk-url";

/**
 * Where this afk tells its children it is listening (AFK-320).
 *
 * The values are Next's own: `start-server.js` writes the port it bound to
 * `PORT` and the whole origin to `__NEXT_PRIVATE_ORIGIN` on consecutive
 * lines, in dev, under `next start`, and in the standalone `server.js` the
 * release ships. The order below is what makes a Next upgrade that drops the
 * private name degrade to a worse answer rather than to none.
 */
const NAMES = ["AFK_URL", "__NEXT_PRIVATE_ORIGIN", "PORT"] as const;

let saved: Partial<Record<(typeof NAMES)[number], string | undefined>>;

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  for (const n of NAMES) delete process.env[n];
  // The "which source answered" line is said once per process, and the memo
  // lives on globalThis so a hot reload cannot make it say it again.
  delete (globalThis as { __afkOriginAnnounced?: string }).__afkOriginAnnounced;
  vi.spyOn(log, "info").mockImplementation(() => {});
});

afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
  vi.restoreAllMocks();
});

describe("the origin a session is told to report to", () => {
  it("prefers an AFK_URL somebody set over anything Next says", () => {
    process.env.AFK_URL = "https://afk.tailnet.ts.net";
    process.env.__NEXT_PRIVATE_ORIGIN = "http://127.0.0.1:2350";
    process.env.PORT = "2350";
    expect(afkOrigin()).toBe("https://afk.tailnet.ts.net");
  });

  /* Next's own answer, and the one that carries the host as well as the
     port. It is written *after* the port is chosen, so a dev server pushed
     off 2351 onto another port still says where it really is. */
  it("takes Next's origin when nobody has said otherwise", () => {
    process.env.__NEXT_PRIVATE_ORIGIN = "http://127.0.0.1:2393";
    process.env.PORT = "2393";
    expect(afkOrigin()).toBe("http://127.0.0.1:2393");
  });

  /* The fallback exists because `__NEXT_PRIVATE_ORIGIN` is a private name
     that a Next upgrade may remove, and losing it would be silent: sessions
     would simply stop carrying AFK_URL and evals would stop being recorded
     with nothing in the log to say why. `PORT` is set on the line before it,
     so it survives a port retry too. */
  it("falls back to the port Next bound, rather than to nothing", () => {
    process.env.PORT = "2350";
    expect(afkOrigin()).toBe("http://127.0.0.1:2350");
  });

  /* Null is a real answer, not a failure: it is every test, every script, and
     any process that is not the Next server. A session spawned without it
     carries no AFK_URL, and the wrapper's "this run was not recorded, and
     why" line is written for exactly this. */
  it("is null when nothing knows, rather than guessing a port", () => {
    expect(afkOrigin()).toBeNull();
  });

  it("ignores a PORT that is not a port", () => {
    process.env.PORT = "";
    expect(afkOrigin()).toBeNull();
    process.env.PORT = "not-a-number";
    expect(afkOrigin()).toBeNull();
  });

  /* A trailing slash would make the wrapper build `…//api/spend/eval`. Next
     never emits one; a human setting AFK_URL by hand very well might. */
  it("strips a trailing slash so a path can be appended to it", () => {
    process.env.AFK_URL = "http://127.0.0.1:2350/";
    expect(afkOrigin()).toBe("http://127.0.0.1:2350");
  });

  /* Said once per process and not once per session start — every spawn asks
     this — but said at all, so that the day the private name disappears the
     platform log shows the fallback taking over. */
  it("says which source answered, once", () => {
    process.env.__NEXT_PRIVATE_ORIGIN = "http://127.0.0.1:2350";
    afkOrigin();
    afkOrigin();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(vi.mocked(log.info).mock.calls[0][1]).toContain("__NEXT_PRIVATE_ORIGIN");
  });
});
