import { afterEach, describe, expect, it, vi } from "vitest";
import { AFK_PG, MAX_BYTES, personMasker, pgInstanceNames, pgRecordLine, PREVIOUS, readHubLog, YIELD_EVERY, YIELD_MS, type HubLogDeps } from "./hub-log";
import { makeRules } from "./redaction";

/**
 * read_hub_log's reading (AFK-4064): both pods' lines in time order, each
 * marked, redacted and masked before the filter, and failing closed.
 */

const GITHUB = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`;
const ISSUED = "afk-issued-session-token-0123456789abcdef";

const LEADER = [
  `2026-10-31T15:00:01.000000000Z {"level":"info","module":"ready-sweep","msg":"the ready sweep could not start AFK-1: its cell is full"}`,
  `2026-10-31T15:00:03.000000000Z {"level":"error","module":"lander","msg":"push refused for ${GITHUB}"}`,
  `2026-10-31T15:00:05.000000000Z {"level":"info","module":"sign-in","msg":"Ada Lovelace (ada@example.com, sub 9f8e7d6c) signed in"}`,
].join("\n");
const STANDBY = [
  `2026-10-31T15:00:02.000000000Z {"level":"info","module":"leader","msg":"afk-hub-b/1/x stands by for the lease"}`,
  `2026-10-31T15:00:04.000000000Z {"level":"warn","module":"ready-sweep","msg":"could not revive AFK-2: token ${ISSUED}"}`,
].join("\n");

/** afk-pg's lines as CloudNativePG writes them: one JSON record each, with fields a read must never return. */
const pgRecord = (stamp: string, record: Record<string, unknown>, logger = "postgres") =>
  `${stamp} ${JSON.stringify({ level: "info", ts: stamp, logger, msg: "record", logging_pod: "afk-pg-1", record })}`;
const CANCELLED = {
  log_time: "2026-11-21 08:00:31.004 UTC",
  user_name: "afk_owner",
  database_name: "afk",
  connection_from: "10.244.1.17:51522",
  application_name: "Ada Lovelace's psql",
  error_severity: "ERROR",
  sql_state_code: "57014",
  message: "canceling statement due to statement timeout",
  detail: "Key (email)=(ada@example.com) already exists.",
  hint: "a hint naming a row",
  context: "SQL function \"f\" statement 1",
  query: "select count(*) from session_events where session_id = $1",
};
const PRIMARY = [
  pgRecord("2026-11-21T08:00:31.000000000Z", CANCELLED),
  pgRecord("2026-11-21T08:00:33.000000000Z", { error_severity: "ERROR", sql_state_code: "28P01", message: `password authentication failed, token ${ISSUED}`, user_name: "x" }),
  `2026-11-21T08:00:34.000000000Z {"level":"info","logger":"instance-manager","msg":"checkpoint","client":"10.244.1.17"}`,
  "2026-11-21T08:00:35.000000000Z not json at all",
].join("\n");
const REPLICA = pgRecord("2026-11-21T08:00:32.000000000Z", { error_severity: "LOG", message: "restartpoint complete" });

function deps(over: Partial<HubLogDeps> = {}): HubLogDeps {
  return {
    pods: async () => [
      { pod: "afk-hub-a", role: "leader" },
      { pod: "afk-hub-b", role: "standby" },
    ],
    pgPods: async () => ["afk-pg-1", "afk-pg-2"],
    read: async (pod, _s, _t, container) => (container === "postgres" ? (pod === "afk-pg-1" ? PRIMARY : REPLICA) : pod === "afk-hub-a" ? LEADER : STANDBY),
    previous: async () => "",
    rules: async () => makeRules([[ISSUED, "afk session token"]]),
    people: async () => ["Ada Lovelace", "9f8e7d6c"],
    ...over,
  };
}

describe("readHubLog", () => {
  it("merges both pods' lines in time order, each marked with its role and pod", async () => {
    const got = await readHubLog({}, deps());
    expect(got.lines.map((l) => l.split(" ").slice(0, 3).join(" "))).toEqual([
      "2026-10-31T15:00:01.000000000Z leader afk-hub-a",
      "2026-10-31T15:00:02.000000000Z standby afk-hub-b",
      "2026-10-31T15:00:03.000000000Z leader afk-hub-a",
      "2026-10-31T15:00:04.000000000Z standby afk-hub-b",
      "2026-10-31T15:00:05.000000000Z leader afk-hub-a",
    ]);
    expect(got.pods).toEqual([
      { pod: "afk-hub-a", role: "leader", read: 3 },
      { pod: "afk-hub-b", role: "standby", read: 2 },
    ]);
  });

  it("returns a secret the rules know as its placeholder, by pattern and by exact match", async () => {
    const got = await readHubLog({}, deps());
    const text = got.lines.join("\n");
    expect(text).not.toContain(GITHUB);
    expect(text).not.toContain(ISSUED);
    expect(text).toMatch(/push refused for \[redacted: [^\]]+\]/);
    expect(text).toContain("token [redacted: afk session token …cdef]");
    expect(got.redacted).toBe(2);
  });

  it("masks People: a known name and subject exactly, any email by pattern", async () => {
    const got = await readHubLog({ grep: "signed in" }, deps());
    expect(got.lines).toHaveLength(1);
    expect(got.lines[0]).toContain(`"msg":"[person] ([person], sub [person]) signed in"`);
    expect(got.masked).toBe(3);
  });

  it("filters on the line as returned, so a filter can't find a secret", async () => {
    expect((await readHubLog({ grep: "READY-SWEEP" }, deps())).lines).toHaveLength(2);
    expect((await readHubLog({ grep: ISSUED.slice(0, 20) }, deps())).lines).toEqual([]);
    expect((await readHubLog({ grep: "ada@example.com" }, deps())).lines).toEqual([]);
  });

  it("reads one server where asked, and the newest lines within the count", async () => {
    const standby = await readHubLog({ pod: "standby" }, deps());
    expect(standby.pods.map((p) => p.pod)).toEqual(["afk-hub-b"]);
    const two = await readHubLog({ lines: 2 }, deps());
    expect(two.lines.map((l) => l.slice(0, 30))).toEqual(["2026-10-31T15:00:04.000000000Z", "2026-10-31T15:00:05.000000000Z"]);
    expect(two.cut).toBe(3);
  });

  it("asks each pod for the window in seconds and the scan's lines", async () => {
    const asked: [string, number, number][] = [];
    await readHubLog({ minutes: 90 }, deps({ read: async (pod, s, t) => (asked.push([pod, s, t]), "") }));
    expect(asked).toEqual([
      ["afk-hub-a", 5400, 20_000],
      ["afk-hub-b", 5400, 20_000],
    ]);
  });

  it("holds what it returns to the byte cap, the newest kept", async () => {
    const big = Array.from({ length: 400 }, (_, i) => `2026-10-31T15:${String(i).padStart(6, "0")}Z ${"x".repeat(1000)}`).join("\n");
    const got = await readHubLog({ lines: 500 }, deps({ pods: async () => [{ pod: "afk-hub-a", role: "leader" }], read: async () => big }));
    expect(got.lines.join("\n").length).toBeLessThanOrEqual(MAX_BYTES);
    expect(got.lines.at(-1)).toContain("15:000399Z");
    expect(got.cut).toBeGreaterThan(0);
  });

  it("drops a line the redactor errors on rather than passing it on", async () => {
    const rules = makeRules([]);
    const breaks = {
      ...rules,
      patterns: [
        {
          id: "boom",
          label: () => {
            throw new Error("boom");
          },
          re: /push refused/g,
        },
      ],
    } as never;
    const got = await readHubLog({}, deps({ rules: async () => breaks }));
    expect(got.dropped).toBe(1);
    expect(got.lines.join("\n")).not.toContain(GITHUB);
  });

  it("returns nothing where the people to mask can't be read", async () => {
    await expect(readHubLog({}, deps({ people: async () => Promise.reject(new Error("store down")) }))).rejects.toThrow("store down");
  });

  it("says what failed on a pod and carries on with the other", async () => {
    const got = await readHubLog({}, deps({ read: async (pod) => (pod === "afk-hub-b" ? Promise.reject(new Error("403 forbidden")) : LEADER) }));
    expect(got.pods[1]).toEqual({ pod: "afk-hub-b", role: "standby", read: 0, error: "403 forbidden" });
    expect(got.lines).toHaveLength(3);
  });

  it("reads a restarted pod's previous container too, its lines marked, redacted and masked as live ones (AFK-6145)", async () => {
    // The leader's server ended uncleanly at 14:59 and restarted in its pod.
    const BEFORE = [
      `2026-10-31T14:59:58.000000000Z {"level":"error","module":"leader","msg":"Ada Lovelace's install: lost the lease, token ${ISSUED}"}`,
      `2026-10-31T14:59:59.000000000Z {"level":"fatal","module":"server","msg":"exiting: push refused for ${GITHUB}"}`,
    ].join("\n");
    const asked: [string, number, number][] = [];
    const got = await readHubLog(
      { minutes: 30 },
      deps({ previous: async (pod, s, t) => (asked.push([pod, s, t]), pod === "afk-hub-a" ? BEFORE : "") }),
    );
    expect(asked).toEqual([
      ["afk-hub-a", 1800, 20_000],
      ["afk-hub-b", 1800, 20_000],
    ]);
    expect(got.lines.slice(0, 2)).toEqual([
      `2026-10-31T14:59:58.000000000Z leader afk-hub-a ${PREVIOUS} {"level":"error","module":"leader","msg":"[person]'s install: lost the lease, token [redacted: afk session token …cdef]"}`,
      expect.stringMatching(/^2026-10-31T14:59:59\.000000000Z leader afk-hub-a previous \{"level":"fatal","module":"server","msg":"exiting: push refused for \[redacted: [^\]]+\]"\}$/),
    ]);
    expect(got.lines.slice(2).every((l) => !l.includes(` ${PREVIOUS} `))).toBe(true);
    expect(got.pods).toEqual([
      { pod: "afk-hub-a", role: "leader", read: 3, previous: 2 },
      { pod: "afk-hub-b", role: "standby", read: 2 },
    ]);
    expect(got.redacted).toBe(4);
    // grep and the lines cap hold across both containers.
    const last = await readHubLog({ grep: "exiting", lines: 1 }, deps({ previous: async (pod) => (pod === "afk-hub-a" ? BEFORE : "") }));
    expect(last.lines).toHaveLength(1);
    expect(last.lines[0]).toContain("leader afk-hub-a previous ");
  });

  it("says what failed on a previous container and keeps the live lines", async () => {
    const got = await readHubLog({}, deps({ previous: async () => Promise.reject(new Error("503 unavailable")) }));
    expect(got.pods[0]).toEqual({ pod: "afk-hub-a", role: "leader", read: 3, previousError: "503 unavailable" });
    expect(got.lines).toHaveLength(5);
  });

  it("reads afk-pg's instances' postgres container where asked, keeping only each record's severity, SQLSTATE, message and statement (AFK-8118)", async () => {
    const asked: [string, string][] = [];
    const got = await readHubLog(
      { pod: AFK_PG },
      deps({ read: async (pod, _s, _t, container) => (asked.push([pod, container]), pod === "afk-pg-1" ? PRIMARY : REPLICA), previous: async (pod, _s, _t, container) => (asked.push([`${pod} previous`, container]), "") }),
    );
    expect(asked).toEqual([
      ["afk-pg-1", "postgres"],
      ["afk-pg-1 previous", "postgres"],
      ["afk-pg-2", "postgres"],
      ["afk-pg-2 previous", "postgres"],
    ]);
    expect(got.lines).toEqual([
      "2026-11-21T08:00:31.000000000Z afk-pg afk-pg-1 ERROR 57014 canceling statement due to statement timeout | statement: select count(*) from session_events where session_id = $1",
      "2026-11-21T08:00:32.000000000Z afk-pg afk-pg-2 LOG restartpoint complete",
      "2026-11-21T08:00:33.000000000Z afk-pg afk-pg-1 ERROR 28P01 password authentication failed, token [redacted: afk session token …cdef]",
    ]);
    // The instance manager's own line and one that isn't JSON are no Postgres record.
    expect(got.dropped).toBe(2);
    expect(got.pods).toEqual([
      { pod: "afk-pg-1", role: AFK_PG, read: 4 },
      { pod: "afk-pg-2", role: AFK_PG, read: 1 },
    ]);
    const text = got.lines.join("\n");
    for (const gone of ["ada@example.com", "afk_owner", "10.244.1.17", "Ada Lovelace", "a hint naming a row", "SQL function"]) expect(text).not.toContain(gone);
    // The server's lines stay apart: "both" never reads afk-pg.
    expect((await readHubLog({}, deps())).pods.map((p) => p.pod)).toEqual(["afk-hub-a", "afk-hub-b"]);
  });

  it("keeps the instance manager's liveness lines alone of its own, as their level, message, apiServerErr and error (AFK-13902)", async () => {
    const LIVENESS = [
      `2026-12-11T13:29:11.000000000Z ${JSON.stringify({
        level: "error",
        ts: "2026-12-11T13:29:11.000000000Z",
        msg: "Instance connectivity error - liveness probe failing",
        logger: "instance-manager",
        logging_pod: "afk-pg-1",
        apiServerReachable: false,
        apiServerErr: "context deadline exceeded",
        error: `liveness check failed: instance connectivity error for instance [afk-pg-2] with ip [10.244.2.9] (requestTimeout:2000 connectionTimeout:1000): token ${ISSUED}`,
        stacktrace: "github.com/cloudnative-pg/machinery/pkg/log.(*logger).Error",
        caller: "probes/liveness.go:115",
      })}`,
      `2026-12-11T13:29:21.000000000Z ${JSON.stringify({
        level: "warning",
        ts: "2026-12-11T13:29:21.000000000Z",
        msg: "Instance connectivity error - liveness probe succeeding because the API server is reachable",
        logging_pod: "afk-pg-1",
        err: "liveness check failed: instance connectivity error for instance [afk-pg-2] with ip [10.244.2.9] (requestTimeout:2000 connectionTimeout:1000): dial tcp 10.244.2.9:8000: i/o timeout",
        client: "Ada Lovelace",
      })}`,
      `2026-12-11T13:29:22.000000000Z ${JSON.stringify({ level: "error", msg: "Instance connectivity error - liveness probe failing at last", error: "near miss" })}`,
      `2026-12-11T13:29:23.000000000Z ${JSON.stringify({ level: "info", msg: "Readiness probe failing", logging_pod: "afk-pg-1" })}`,
    ].join("\n");
    const got = await readHubLog({ pod: AFK_PG }, deps({ read: async (pod) => (pod === "afk-pg-1" ? LIVENESS : "") }));
    expect(got.lines).toEqual([
      "2026-12-11T13:29:11.000000000Z afk-pg afk-pg-1 ERROR Instance connectivity error - liveness probe failing | apiServerErr: context deadline exceeded | error: liveness check failed: instance connectivity error for instance [afk-pg-2] with ip [10.244.2.9] (requestTimeout:2000 connectionTimeout:1000): token [redacted: afk session token …cdef]",
      "2026-12-11T13:29:21.000000000Z afk-pg afk-pg-1 WARNING Instance connectivity error - liveness probe succeeding because the API server is reachable | error: liveness check failed: instance connectivity error for instance [afk-pg-2] with ip [10.244.2.9] (requestTimeout:2000 connectionTimeout:1000): dial tcp 10.244.2.9:8000: i/o timeout",
    ]);
    // Any other line of its own is still withheld, a message near the two among them.
    expect(got.dropped).toBe(2);
    const text = got.lines.join("\n");
    for (const gone of ["stacktrace", "machinery", "liveness.go", "logging_pod", "instance-manager", "Ada Lovelace", "Readiness"]) expect(text).not.toContain(gone);
  });

  it("says so where no afk-pg instance is named", async () => {
    await expect(readHubLog({ pod: AFK_PG }, deps({ pgPods: async () => [] }))).rejects.toThrow(/no afk-pg instance is named/);
  });

  it("says so off a hub", async () => {
    await expect(readHubLog({}, deps({ pods: async () => [] }))).rejects.toThrow(/not a hub/);
  });
});

describe("pgInstanceNames", () => {
  it("names afk-pg's instances the afk-pg-disk reader answered, and nothing that isn't a pod's name", () => {
    expect(pgInstanceNames({ instances: [{ name: "afk-pg-2", data: null }, { name: "afk-pg-1" }, { name: "afk-pg-1" }] })).toEqual(["afk-pg-1", "afk-pg-2"]);
    expect(pgInstanceNames({ instances: [{ name: "../secrets/x" }, { name: 7 }, null] })).toEqual([]);
    expect(pgInstanceNames(null)).toEqual([]);
  });
});

describe("pgRecordLine", () => {
  it("keeps the timestamp and the record's severity, SQLSTATE, message and statement alone", () => {
    expect(pgRecordLine(pgRecord("2026-11-21T08:00:31Z", CANCELLED))).toBe(
      "2026-11-21T08:00:31Z ERROR 57014 canceling statement due to statement timeout | statement: select count(*) from session_events where session_id = $1",
    );
  });

  it("takes nothing that isn't a Postgres record with a message", () => {
    expect(pgRecordLine(`2026-11-21T08:00:31Z {"level":"info","msg":"Ada Lovelace"}`)).toBeNull();
    expect(pgRecordLine(pgRecord("2026-11-21T08:00:31Z", { error_severity: "LOG", detail: "a row" }))).toBeNull();
    expect(pgRecordLine("2026-11-21T08:00:31Z {broken")).toBeNull();
  });
});

describe("personMasker", () => {
  it("masks a tailnet login and a push endpoint by pattern, and ignores names too short to be safe", () => {
    const mask = personMasker(["Al"]);
    const got = mask("Al asked: someone@github, https://web.push.apple.com/QGx1yZ-abc and Al again");
    expect(got.text).toBe("Al asked: [person], [person] and Al again");
    expect(got.count).toBe(2);
  });

  it("masks case-blind, the longest name first", () => {
    expect(personMasker(["Ada", "Ada Lovelace"])("ADA LOVELACE and ada").text).toBe("[person] and [person]");
  });

  it("masks an address whose local part is a name as one mark, domain and all (AFK-13535)", () => {
    expect(personMasker(["alice"])("alice@example.com")).toEqual({ text: "[person]", count: 1 });
    expect(personMasker(["alice"])("mail bob.alice@example.com, alice@github and alice")).toEqual({
      text: "mail [person], [person] and [person]",
      count: 3,
    });
    expect(personMasker(["Ada Fixture"])("Ada Fixture@github")).toEqual({ text: "[person]", count: 1 });
  });

  it("reads a stand-in character the line already holds as the line's own, not a name", () => {
    expect(personMasker([])("x\uE000@a.com")).toEqual({ text: "x\uE000@a.com", count: 0 });
    expect(personMasker(["alice"])("\uE000 alice@a.com \uE000")).toEqual({ text: "\uE000 [person] \uE000", count: 1 });
  });
});

describe("personMasker's patterns, linear (AFK-13449)", () => {
  /**
   * The masking as regexes, read the scanner against: the exact name as a
   * stand-in, the patterns as they were before AFK-13449 with the stand-in a
   * local character, then the names no address swallowed (AFK-13535).
   */
  const NAME = "\uE000";
  const REGEX = [
    /[A-Za-z0-9._%+\uE000-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
    /[A-Za-z0-9._%+\uE000-]+@(?:github|passkey)\b/g,
  ];
  const ENDPOINT = /https:\/\/(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com)\/[^\s"'\\]*/g;
  const before = (known: string, line: string) => {
    let names = 0;
    let count = 0;
    let text = line.replace(new RegExp(known, "gi"), () => (names++, NAME));
    for (const re of REGEX) text = text.replace(re, (m) => ((names -= m.split(NAME).length - 1), count++, "[person]"));
    text = text.split(NAME).join("[person]");
    count += names;
    text = text.replace(ENDPOINT, () => (count++, "[person]"));
    return { text, count };
  };

  it("masks what the regexes mask, text and count, on fixed cases", () => {
    const mask = personMasker(["Ada Fixture"]);
    for (const line of [
      "a@b-c.d_e@f.com",
      "x@github_y",
      "x@github-y",
      "x@githubs",
      "x@github",
      "x@passkey.",
      "Ada Fixture@github and ada fixture@example.com",
      "@a.b a@ @@x.y a@b@c.d",
      "mail ada@example.com, then bob+x@sub.example.co.uk; and %@a.b",
      "a@b.c@d.e",
      "https://web.push.apple.com/QGx1yZ-abc?u=ada@example.com",
      "x@-.-",
      "",
    ]) {
      expect(mask(line), line).toEqual(before("Ada Fixture", line));
    }
  });

  it("masks what the regexes mask, text and count, on a generated corpus", () => {
    const mask = personMasker(["Ada Fixture"]);
    const pieces = ["@", ".", "_", "-", "%", "+", "a", "Z", "7", " ", "github", "passkey", "Ada Fixture", ",", "com"];
    // A fixed linear congruential sequence, so a failing line is the same on every run.
    let seed = 13449;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
    for (let n = 0; n < 5_000; n++) {
      let line = "";
      for (let k = next() % 24; k > 0; k--) line += pieces[next() % pieces.length];
      expect(mask(line), line).toEqual(before("Ada Fixture", line));
    }
  });

  it("masks 2 MiB of 8 KiB lines with no '@' in well under a second, and as long of '@'s with no domain", () => {
    const mask = personMasker(["Ada Fixture"]);
    const kib8 = (s: string) => s.repeat(Math.ceil((8 * 1024) / s.length)).slice(0, 8 * 1024);
    for (const line of [kib8("a.b-c_d%e+f"), kib8("a@"), kib8("a@b-")]) {
      const start = performance.now();
      for (let i = 0; i < 256; i++) expect(mask(line).count).toBe(0);
      expect(performance.now() - start, line.slice(0, 12)).toBeLessThan(500);
    }
  });
});

describe("readHubLog's pauses (AFK-13449)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives the event loop a turn once cleaning has run YIELD_MS, before YIELD_EVERY lines", async () => {
    const n = 50;
    expect(n).toBeLessThan(YIELD_EVERY);
    const lines = Array.from({ length: n }, (_, i) => `2026-12-08T20:00:00.${String(i).padStart(4, "0")}Z line ${i}`).join("\n");
    // Each reading of the clock is YIELD_MS past the last, as if every line took that long to clean.
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += YIELD_MS));
    let turns = 0;
    let ticking = true;
    const tick = () => {
      if (!ticking) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const got = await readHubLog({ pod: "leader", lines: 1 }, deps({ read: async () => lines }));
    ticking = false;
    expect(got.lines).toHaveLength(1);
    // A pass that never yields lets the ticker run once at most, after the read resolves.
    expect(turns).toBeGreaterThanOrEqual(n - 1);
  });
});
