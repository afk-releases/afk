import { describe, expect, it } from "vitest";
import { parseChecks } from "./checks";
import { journeysProblems, parseJourneys } from "./journeys-spec";

const ONE = `journeys:
  afk-12:
    test:
      file: e2e/journeys/explore-and-file.spec.ts
      name: an idea explored and filed as a todo
    fast: e2e
    slow: pnpm exec playwright test e2e/journeys/explore-and-file.spec.ts
    surfaces:
      - kind: browser
        name: Desk
      - kind: simulator
        name: The manager's phone
`;

/** ONE on its browser alone: its simulator would need a Mac journey check (AFK-1864). */
const BROWSER = ONE.replace("      - kind: simulator\n        name: The manager's phone\n", "");

describe("parseJourneys (AFK-1850)", () => {
  it("reads each ref's test, how it runs and its surfaces, upper-casing the ref", () => {
    expect(parseJourneys(ONE)).toEqual({
      journeys: [
        {
          ref: "AFK-12",
          test: { file: "e2e/journeys/explore-and-file.spec.ts", name: "an idea explored and filed as a todo" },
          fast: "e2e",
          slow: "pnpm exec playwright test e2e/journeys/explore-and-file.spec.ts",
          surfaces: [
            { kind: "browser", name: "Desk" },
            { kind: "simulator", name: "The manager's phone" },
          ],
          waiting: [],
          onCopy: false,
        },
      ],
      baseUrl: null,
      copy: null,
      roomWaits: null,
    });
  });

  it("reads an empty file, or one with no journeys yet, as none", () => {
    expect(parseJourneys("")).toEqual({ journeys: [], baseUrl: null, copy: null, roomWaits: null });
    expect(parseJourneys("journeys:\n")).toEqual({ journeys: [], baseUrl: null, copy: null, roomWaits: null });
  });

  it("reads base_url, the variable the product's test config reads its base URL from (AFK-3636)", () => {
    expect(parseJourneys("base_url: E2E_BASE_URL\njourneys:\n").baseUrl).toBe("E2E_BASE_URL");
    expect(() => parseJourneys("base_url: http://x\n")).toThrow(/base_url: is http:\/\/x — write the name of an environment variable/);
    expect(() => parseJourneys("base_url: [A]\n")).toThrow(/base_url: must be text/);
  });

  it("reads room_waits, the path on a staging place that says what of the test waited for room (AFK-8193)", () => {
    expect(parseJourneys("room_waits: /api/sessions/room-waits\njourneys:\n").roomWaits).toBe("/api/sessions/room-waits");
    expect(() => parseJourneys("room_waits: api/x\n")).toThrow(/room_waits: is api\/x — write a path on the staging place with no query/);
    expect(() => parseJourneys("room_waits: /api/x?since=1\n")).toThrow(/room_waits: is \/api\/x\?since=1/);
    expect(() => parseJourneys("room_waits: \"/api/x'y\"\n")).toThrow(/write a path on the staging place/);
    expect(() => parseJourneys("room_waits: [a]\n")).toThrow(/room_waits: must be text/);
  });

  it("reads copy, how a replay serves the product at its commit (AFK-3703)", () => {
    expect(parseJourneys('copy:\n  run: sh e2e/serve.sh "$PORT"\n  health: /api/version\n  memory: 8g\n').copy).toEqual({
      run: 'sh e2e/serve.sh "$PORT"',
      health: "/api/version",
      memoryBytes: 8 * 1024 ** 3,
      cpuMillis: null,
    });
    expect(parseJourneys("copy: { run: serve }\n").copy).toEqual({ run: "serve", health: "/", memoryBytes: null, cpuMillis: null });
    // The replay's CPU, read as a check's `cpu:` is (AFK-6039).
    expect(parseJourneys("copy: { run: serve, cpu: 3000m }\n").copy?.cpuMillis).toBe(3000);
    expect(parseJourneys("copy: { run: serve, cpu: 2.5 }\n").copy?.cpuMillis).toBe(2500);
    expect(() => parseJourneys("copy: { run: s, cpu: lots }\n")).toThrow(/copy: cpu: is "lots": write CPUs like/);
    expect(() => parseJourneys("copy: serve\n")).toThrow(/copy: must be a map with run:/);
    expect(() => parseJourneys("copy: { health: / }\n")).toThrow(/copy: run: must be text/);
    expect(() => parseJourneys("copy: { run: s, port: 1 }\n")).toThrow(/has port:, which it doesn't know — a copy has run:, health:, memory: and cpu:/);
    expect(() => parseJourneys("copy: { run: s, health: http://x/ }\n")).toThrow(/health: is http:\/\/x\/ — write a path/);
    expect(() => parseJourneys("copy: { run: s, memory: lots }\n")).toThrow(/copy: memory: is "lots"/);
  });

  it.each([
    ["journeys: [", /is not YAML/],
    ["- a\n- b\n", /must be a map with journeys:/],
    ["checks: {}\n", /has checks:, which it doesn't know — it holds only base_url:, copy:, room_waits: and journeys:/],
    ["journeys: [AFK-1]\n", /journeys: must be a map of journey refs/],
    ["journeys:\n  pay: {}\n", /pay is not a ref/],
    ["journeys:\n  AFK-1: {}\n  afk-1: {}\n", /AFK-1 is declared twice/],
    ["journeys:\n  AFK-1: { test: x }\n", /AFK-1's test: must be a map with file: and name:/],
    ["journeys:\n  AFK-1: { test: { file: /abs.ts, name: n }, fast: f, slow: s, surfaces: [{ kind: browser, name: D }] }\n", /relative to the repo's root/],
    ["journeys:\n  AFK-1: { test: { file: ../out.ts, name: n }, fast: f, slow: s, surfaces: [{ kind: browser, name: D }] }\n", /relative to the repo's root/],
    ["journeys:\n  AFK-1: { test: { file: a.ts }, fast: f, slow: s, surfaces: [{ kind: browser, name: D }] }\n", /test: name: must be text/],
    ["journeys:\n  AFK-1: { test: { file: a.ts, name: n }, slow: s, surfaces: [{ kind: browser, name: D }] }\n", /fast: must be text: the name of the check/],
    ["journeys:\n  AFK-1: { test: { file: a.ts, name: n }, fast: f, surfaces: [{ kind: browser, name: D }] }\n", /slow: must be text/],
    ["journeys:\n  AFK-1: { test: { file: a.ts, name: n }, fast: f, slow: s, surfaces: [] }\n", /surfaces: must list what it runs on/],
    ["journeys:\n  AFK-1: { test: { file: a.ts, name: n }, fast: f, slow: s, surfaces: [{ kind: tv, name: D }] }\n", /kind: is tv — write one of browser, simulator, terminal, http/],
    ["journeys:\n  AFK-1: { test: { file: a.ts, name: n }, fast: f, slow: s, surfaces: [{ kind: browser }] }\n", /surfaces\[0\]'s name: must be text/],
    ["journeys:\n  AFK-1: { test: { file: a.ts, name: n }, fast: f, slow: s, surfaces: [{ kind: browser, name: D }], tags: [x] }\n", /has tags:, which it doesn't know/],
  ])("refuses %j, saying where", (text, why) => {
    expect(() => parseJourneys(text)).toThrow(why);
  });

  it("reads waiting, the titles of the steps that wait on work, in order (AFK-4635)", () => {
    const marked = BROWSER + "    waiting:\n      - The exploration asks a question\n      - '  The exploration files a todo  '\n";
    expect(parseJourneys(marked).journeys[0].waiting).toEqual(["The exploration asks a question", "The exploration files a todo"]);
    expect(parseJourneys(BROWSER + "    waiting: []\n").journeys[0].waiting).toEqual([]);
    expect(parseJourneys(BROWSER + "    waiting:\n").journeys[0].waiting).toEqual([]);
  });

  it("refuses a waiting entry that is empty or isn't text, and a title named twice, saying where (AFK-4635)", () => {
    expect(() => parseJourneys(BROWSER + "    waiting: The exploration asks a question\n")).toThrow(/journeys: AFK-12's waiting: must list the titles of the steps/);
    expect(() => parseJourneys(BROWSER + "    waiting:\n      - A step\n      - ''\n")).toThrow(/journeys: AFK-12's waiting\[1\] must be text: a step's title/);
    expect(() => parseJourneys(BROWSER + "    waiting:\n      - 3\n")).toThrow(/journeys: AFK-12's waiting\[0\] must be text/);
    expect(() => parseJourneys(BROWSER + "    waiting:\n      - { title: A step }\n")).toThrow(/waiting\[0\] must be text/);
    expect(() => parseJourneys(BROWSER + "    waiting:\n      - A step\n      - A step\n")).toThrow(/journeys: AFK-12's waiting: names A step twice/);
  });

  it("reads replay: copy, a journey replayed on a copy of the candidate, and refuses any other value (AFK-10901)", () => {
    expect(parseJourneys(BROWSER + "    replay: copy\n").journeys[0].onCopy).toBe(true);
    expect(parseJourneys(BROWSER + "    replay:\n").journeys[0].onCopy).toBe(false);
    expect(() => parseJourneys(BROWSER + "    replay: staging\n")).toThrow(/journeys: AFK-12's replay: is staging — the one it takes is copy/);
    expect(() => parseJourneys(BROWSER + "    replay: true\n")).toThrow(/journeys: AFK-12's replay: is true/);
  });

  it("takes terminal and http surfaces (AFK-1865)", () => {
    const file = parseJourneys("journeys:\n  AFK-1: { test: { file: a.sh, name: n }, fast: f, slow: s, surfaces: [{ kind: terminal, name: Shell }, { kind: http, name: Orders API }] }\n");
    expect(file.journeys[0].surfaces).toEqual([
      { kind: "terminal", name: "Shell" },
      { kind: "http", name: "Orders API" },
    ]);
  });
});

describe("journeysProblems (AFK-1850)", () => {
  it("holds a simulator journey to one simulator and a Mac journey check (AFK-1864)", () => {
    const sim = (surfaces: string) => parseJourneys(`journeys:\n  afk-12:\n    test: { file: e2e/j.spec.ts, name: j }\n    fast: sim\n    slow: npx playwright test\n    surfaces: ${surfaces}\n`);
    const mac = parseChecks("checks:\n  sim: { where: mac, mac: { kind: journey, scheme: App, device: iPhone 17 }, run: npx playwright test, report: r.xml }\n");
    const image = parseChecks("image: alpine:3\nchecks:\n  sim: { run: npx playwright test, report: r.xml }\n");
    const one = "[{ kind: browser, name: Desk }, { kind: simulator, name: Till }]";
    expect(journeysProblems(sim(one), new Set(["AFK-12"]), mac)).toEqual([]);
    expect(journeysProblems(sim(one), new Set(["AFK-12"]), image)).toEqual([
      "AFK-12 runs on a simulator, so its fast: must name a Mac journey check (mac: kind: journey), which sim isn't",
    ]);
    expect(journeysProblems(sim("[{ kind: simulator, name: Phone }, { kind: simulator, name: Till }]"), new Set(["AFK-12"]), mac)).toEqual([
      "AFK-12 runs on 2 simulators, and a Mac journey check boots one",
    ]);
  });

  it("refuses surfaces afk can't record together, a simulator beside http among them (AFK-3783)", () => {
    const decl = (surfaces: string) => parseJourneys(`journeys:\n  afk-12:\n    test: { file: e2e/j.spec.ts, name: j }\n    fast: sim\n    slow: npx playwright test\n    surfaces: ${surfaces}\n`);
    const mac = parseChecks("checks:\n  sim: { where: mac, mac: { kind: journey, scheme: App, device: iPhone 17 }, run: npx playwright test, report: r.xml }\n");
    expect(journeysProblems(decl("[{ kind: simulator, name: Till }, { kind: http, name: Orders API }]"), new Set(["AFK-12"]), mac)).toEqual([
      "AFK-12 runs on a simulator beside an http surface, and afk doesn't record those together yet",
    ]);
    expect(journeysProblems(decl("[{ kind: simulator, name: Till }, { kind: terminal, name: Shell }]"), new Set(["AFK-12"]), mac)).toEqual([
      "AFK-12 runs on a terminal beside a browser or a simulator, and afk doesn't record those into one recording yet",
    ]);
  });

  const checks = parseChecks("image: alpine:3\nchecks:\n  e2e: { run: pnpm exec playwright test, report: test-results/e2e.json }\n");

  it("finds nothing wrong where each ref is the product's and each fast check is declared", () => {
    expect(journeysProblems(parseJourneys(BROWSER), new Set(["AFK-12"]), checks)).toEqual([]);
  });

  it("names a ref that isn't one of the product's journeys, and a fast check nothing declares", () => {
    expect(journeysProblems(parseJourneys(BROWSER), new Set(["AFK-13"]), parseChecks("image: alpine:3\nchecks:\n  types: tsc\n"))).toEqual([
      "AFK-12 is not one of this product's journeys — add_journey mints a journey's ref",
      "AFK-12's fast: names e2e, which .afk/checks.yaml doesn't declare",
    ]);
    expect(journeysProblems(parseJourneys(BROWSER), new Set(["AFK-12"]), null)).toEqual([
      "AFK-12's fast: names e2e, which .afk/checks.yaml doesn't declare",
    ]);
  });

  it("names a fast check run at landing that declares no report, since a journey's result is read from it there (AFK-1852)", () => {
    expect(journeysProblems(parseJourneys(BROWSER), new Set(["AFK-12"]), parseChecks("image: alpine:3\nchecks:\n  e2e: pnpm exec playwright test\n"))).toEqual([
      "AFK-12's fast: names e2e, which declares no report:, so its result can't be read at landing",
    ]);
  });

  it("refuses replay: copy where the file has no copy: to serve the candidate on (AFK-10901)", () => {
    const marked = BROWSER + "    replay: copy\n";
    expect(journeysProblems(parseJourneys(marked), new Set(["AFK-12"]), checks)).toEqual([
      "AFK-12 says replay: copy, but .afk/journeys.yaml has no copy: to serve the candidate on",
    ]);
    expect(journeysProblems(parseJourneys(`copy:\n  run: sh e2e/serve.sh "$PORT"\n` + marked), new Set(["AFK-12"]), checks)).toEqual([]);
  });

  it("takes a fast check on a schedule, which gates no landing and so needs no report (AFK-5518)", () => {
    expect(journeysProblems(parseJourneys(BROWSER), new Set(["AFK-12"]), parseChecks("image: alpine:3\nchecks:\n  e2e: { run: x, on: schedule, every: 1d }\n"))).toEqual([]);
  });
});
