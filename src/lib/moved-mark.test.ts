// The moved mark (AFK-3354): the switch's stop refuses while a session is
// live or no link code waits, writes the mark as the store's last write and
// prints the final LSN once it is archived; and a server on a marked store
// that isn't the hub it names starts nothing and serves nothing.

import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { holdIfMoved, LINK_CODE_MARGIN_MS, movedAway, movedRefusal, sessionsAtStop, switchOff, type MovedMark, type SwitchActs } from "./moved-mark";

const HUB = "https://machines.example.test";
const mark: MovedMark = { hub: HUB, at: "2026-11-01T09:00:00.000Z", by: "Ada Okafor" };

/** The M5 board's environment exactly as `scripts/install-launchd.sh` wrote it before AFK-2282 deleted it: no AFK_HOME, AFK_HUB or AFK_URL. */
const BOARD_ENV = {
  PORT: "2350",
  HOSTNAME: "127.0.0.1",
  HOME: "/Users/someone",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  NODE_ENV: "production",
  HARNESS_DB: "postgres://afk@127.0.0.1:5442/afk",
  AFK_PG_PASSWORD_FILE: "/Users/someone/.afk/secrets/afk-pg.password",
  AFK_HISTORY_DB_USER: "afk_history",
  AFK_HISTORY_DB_PASSWORD_FILE: "/Users/someone/.afk/secrets/afk-pg-history.password",
};
const HUB_ENV = { AFK_HUB: "1", AFK_URL: `${HUB}/`, HARNESS_DB: "postgres://afk@afk-pg-rw:5432/afk" };

afterEach(async () => {
  await holdIfMoved(async () => null, {});
});

describe("whether a server serves a store", () => {
  it("serves an unmarked store under the M5 board's own environment", () => {
    expect(movedRefusal(null, BOARD_ENV)).toBeNull();
  });

  it("refuses a marked store on the M5, naming the hub", () => {
    expect(movedRefusal(mark, BOARD_ENV)).toMatch(/moved to https:\/\/machines\.example\.test .* is not that hub/);
  });

  it("serves a marked store on the hub it names, whatever the trailing slash", () => {
    expect(movedRefusal(mark, HUB_ENV)).toBeNull();
    expect(movedRefusal(mark, { ...HUB_ENV, AFK_URL: HUB })).toBeNull();
  });

  it("refuses it on another hub, such as a rehearsal's restored past the switch", () => {
    expect(movedRefusal(mark, { ...HUB_ENV, AFK_URL: "https://machines.rehearsal.example.test" })).toMatch(/is the hub at https:\/\/machines\.rehearsal/);
  });

  it("refuses it where AFK_URL names the hub but the server is no hub", () => {
    expect(movedRefusal(mark, { AFK_URL: HUB })).toMatch(/is not that hub/);
  });
});

describe("the boot's hold", () => {
  it("serves an unmarked store", async () => {
    expect(await holdIfMoved(async () => null, BOARD_ENV)).toBeNull();
    expect(movedAway()).toBeNull();
  });

  it("keeps the refusal a marked store gives, for the proxy", async () => {
    const why = await holdIfMoved(async () => mark, BOARD_ENV);
    expect(why).toMatch(/moved to/);
    expect(movedAway()).toBe(why);
  });

  it("is one refusal across bundle copies, as register's and the proxy's are", async () => {
    const why = await holdIfMoved(async () => mark, BOARD_ENV);
    vi.resetModules();
    const fresh = await import("./moved-mark");
    expect(fresh.movedAway()).toBe(why);
    await fresh.holdIfMoved(async () => null, BOARD_ENV);
    expect(movedAway()).toBeNull();
  });

  it("reads AFK_HUB as onHub() does", async () => {
    const { onHub } = await import("./hub");
    for (const AFK_HUB of ["1", "0", "true", undefined]) {
      vi.stubEnv("AFK_HUB", AFK_HUB);
      expect(movedRefusal(mark, { ...process.env, AFK_URL: HUB }) === null).toBe(onHub());
    }
    vi.unstubAllEnvs();
  });

  it("reads again until the store answers, rather than start without knowing", async () => {
    const read = vi.fn<() => Promise<MovedMark | null>>().mockRejectedValueOnce(new Error("ECONNREFUSED")).mockResolvedValueOnce(mark);
    const pause = vi.fn(async () => {});
    const spy = vi.spyOn(log, "error").mockImplementation(() => {});
    expect(await holdIfMoved(read, BOARD_ENV, pause)).toMatch(/moved to/);
    expect(read).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("the proxy on a moved store", () => {
  it("answers every page and route 503, naming the hub", async () => {
    vi.doMock("@/lib/store/bound/sessions", () => ({}));
    const { proxy } = await import("../proxy");
    await holdIfMoved(async () => mark, BOARD_ENV);
    const page = await proxy(new NextRequest("http://127.0.0.1:2350/", { headers: { "x-forwarded-for": "127.0.0.1" } }));
    expect(page.status).toBe(503);
    expect(await page.text()).toContain(HUB);
    const api = await proxy(new NextRequest("http://127.0.0.1:2350/api/mcp", { method: "POST", headers: { "x-forwarded-for": "127.0.0.1" } }));
    expect(api.status).toBe(503);
    expect(((await api.json()) as { error: string }).error).toContain(HUB);
  });
});

/** A store, launchd and an archiver for the stop to drive, recording what it did. */
function fakeM5(o: { live?: number; lateLive?: number; codes?: number; marked?: MovedMark | null; archiveAfter?: number } = {}) {
  const did: string[] = [];
  const said: string[] = [];
  let clock = Date.parse("2026-11-01T08:00:00Z");
  let stored = o.marked ?? null;
  let stopped = false;
  let archiveChecks = 0;
  const session = (i: number) => ({ id: `s${i}`, ref: `AFK-${i}`, title: `session ${i}`, status: "running" });
  const acts: SwitchActs = {
    movedMark: async () => stored,
    writeMovedMark: async (hub, by) => {
      did.push(`mark ${hub} ${by}`);
      stored ??= { hub, at: new Date(clock).toISOString(), by };
      return { mark: stored, lsn: "0/3000148" };
    },
    currentWalLsn: async () => "0/3000150",
    sessionsAtStop: async () => Array.from({ length: stopped ? (o.lateLive ?? 0) : (o.live ?? 0) }, (_, i) => session(i + 1)),
    linkCodesWaiting: async (until) => {
      did.push(`codes until ${until.toISOString()}`);
      return Array.from({ length: o.codes ?? 1 }, () => ({ personId: "ada", personName: "Ada Okafor", expiresAt: "2026-11-05T08:00:00.000Z" }));
    },
    stopServer: async () => {
      did.push("stop");
      stopped = true;
    },
    startServer: async () => {
      did.push("start");
      stopped = false;
    },
    walFileOf: async (lsn) => `0000000100000000000000${lsn === "0/3000148" ? "03" : "04"}`,
    walArchived: async () => ++archiveChecks > (o.archiveAfter ?? 0),
    now: () => new Date(clock),
    pause: async (ms) => {
      clock += ms;
    },
    say: (line) => said.push(line),
  };
  return { acts, did, said, stored: () => stored };
}

describe("the switch's stop", () => {
  it("refuses with a session live, naming it, and stops nothing", async () => {
    const m5 = fakeM5({ live: 1 });
    expect(await switchOff(HUB, "Ada Okafor", m5.acts)).toBe(1);
    expect(m5.said.join("\n")).toMatch(/1 session is live.*\n.*AFK-1 \(running\): session 1/);
    expect(m5.did).not.toContain("stop");
    expect(m5.stored()).toBeNull();
  });

  it("refuses with no link code waiting a day ahead, and stops nothing", async () => {
    const m5 = fakeM5({ codes: 0 });
    expect(await switchOff(HUB, "Ada Okafor", m5.acts)).toBe(1);
    expect(m5.said.join("\n")).toMatch(/no unredeemed link code has a day left/);
    expect(m5.did).toContain(`codes until ${new Date(Date.parse("2026-11-01T08:00:00Z") + LINK_CODE_MARGIN_MS).toISOString()}`);
    expect(m5.did).not.toContain("stop");
  });

  it("names both where both stand", async () => {
    const m5 = fakeM5({ live: 2, codes: 0 });
    expect(await switchOff(HUB, "Ada Okafor", m5.acts)).toBe(1);
    expect(m5.said.join("\n")).toMatch(/2 sessions are live[\s\S]*no unredeemed link code/);
  });

  it("stops the server first, then writes the mark, and prints the final LSN once it is archived", async () => {
    const m5 = fakeM5({ archiveAfter: 3 });
    expect(await switchOff(`${HUB}/`, "Ada Okafor", m5.acts)).toBe(0);
    expect(m5.did.filter((d) => !d.startsWith("codes"))).toEqual(["stop", `mark ${HUB} Ada Okafor`]);
    expect(m5.stored()).toMatchObject({ hub: HUB, by: "Ada Okafor" });
    expect(m5.said).toContain("link code waiting: Ada Okafor's, until 2026-11-05T08:00:00.000Z");
    expect(m5.said).toContain("archived 000000010000000000000003");
    expect(m5.said.at(-1)).toBe("FINAL LSN 0/3000148");
  });

  it("writes no mark where a session went live as the server stopped, and starts the server again", async () => {
    const m5 = fakeM5({ lateLive: 1 });
    expect(await switchOff(HUB, "Ada Okafor", m5.acts)).toBe(1);
    expect(m5.did.filter((d) => !d.startsWith("codes"))).toEqual(["stop", "start"]);
    expect(m5.stored()).toBeNull();
    expect(m5.said.join("\n")).toMatch(/no mark is written[\s\S]*AFK-1 \(running\)/);
  });

  it("says so and exits 1 where the archive never takes the segment, and a second run finishes it", async () => {
    const m5 = fakeM5({ archiveAfter: 1_000 });
    expect(await switchOff(HUB, "Ada Okafor", m5.acts)).toBe(1);
    expect(m5.said.at(-1)).toMatch(/not archived after 10 minutes/);
    const again = fakeM5({ marked: m5.stored(), live: 3, codes: 0 });
    expect(await switchOff(HUB, "Ada Okafor", again.acts)).toBe(0);
    // Marked already, so neither the sessions nor the codes are asked again, and no second mark is written.
    expect(again.did).toEqual(["stop"]);
    expect(again.said.at(-1)).toBe("FINAL LSN 0/3000150");
  });

  it("refuses a store already marked for another hub", async () => {
    const m5 = fakeM5({ marked: { ...mark, hub: "https://other.example.test" } });
    expect(await switchOff(HUB, "Ada Okafor", m5.acts)).toBe(1);
    expect(m5.did).toEqual([]);
  });
});

describe("the sessions a stop would cut off", () => {
  it("are the live ones, and the idle ones on a background task, each once", async () => {
    const found = await sessionsAtStop({
      sessionsLiveAtStop: async () => [{ id: "a", ref: "AFK-1", title: "live", status: "running" }],
      sessionsLostMidWork: async () => [
        { id: "a", kind: "mid_turn" },
        { id: "b", kind: "waiting_on_task" },
      ],
      getSession: (async (id: string) => ({ id, ref: "AFK-2", title: "waiting" })) as never,
    });
    expect(found).toEqual([
      { id: "a", ref: "AFK-1", title: "live", status: "running" },
      { id: "b", ref: "AFK-2", title: "waiting", status: "idle on a background task" },
    ]);
  });
});
