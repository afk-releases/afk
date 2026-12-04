import { describe, expect, it } from "vitest";
import { checkLabel, DEFAULT_CHECK_MEMORY_BYTES, DEFAULT_CHECK_TIMEOUT_MS, envName, inLanes, lanesOf, parseChecks, parseCpu, parseDuration, parseMemory, runsTestRunner, scheduledChecks, shardsOf } from "./checks";
import { checkEnv } from "./check-place/shared";
import { checkArgs } from "./cells/checks";
import { checksToRun, gatingChecks } from "./landing-checks";

const GI = 1024 ** 3;
const MI = 1024 ** 2;

describe("parseChecks", () => {
  it("drops AFK_CELL_ZOT_READ from the env a repo declares, which only the hub's scan sets (AFK-6330)", () => {
    const file = parseChecks("image: alpine:3\nenv:\n  AFK_CELL_ZOT_READ: 1\n  A: b\nchecks:\n  t:\n    run: echo\n    env:\n      AFK_CELL_ZOT_READ: \"1\"\n      C: d\n");
    expect(file.env).toEqual({ A: "b" });
    expect(file.checks[0].env).toEqual({ C: "d" });
  });

  it("reads depth, none where absent, any whole number from 1, and refuses another (AFK-2437, AFK-4435, AFK-8991)", () => {
    // Absent, it is no ceiling of its own (AFK-4435): a train in a cell grows by room.
    expect(parseChecks("image: alpine:3\nchecks:\n  t: echo\n").depth).toBeUndefined();
    expect(parseChecks("").depth).toBeUndefined();
    expect(parseChecks("depth: 3\nimage: alpine:3\nchecks:\n  t: echo\n").depth).toBe(3);
    expect(parseChecks("depth: 12\nimage: alpine:3\nchecks:\n  t: echo\n").depth).toBe(12);
    for (const bad of ["0", "-1", "1.5", "two"]) expect(() => parseChecks(`depth: ${bad}\nimage: alpine:3\nchecks:\n  t: echo\n`)).toThrow(/depth must be a whole number/);
  });

  it("reads checks, their defaults, services and the schedule", () => {
    const file = parseChecks(`
image: node:24-bookworm
env: { TZ: UTC }
setup:
  - pnpm install --frozen-lockfile
checks:
  types: npx tsc --noEmit
  api:
    run: pnpm test:api
    timeout: 10m
    env: { NODE_ENV: test }
    services:
      postgres:
        image: postgres:16
        env: { POSTGRES_PASSWORD: test }
        ports: [5432]
        health: pg_isready -U postgres
  nightly:
    run: pnpm e2e
    image: mcr.microsoft.com/playwright:v1
    on: schedule
    every: 24h
  ios:
    where: mac
    mac: { scheme: App, project: ios/App.xcodeproj, xcode: 26.3 }
`);
    expect(file.image).toBe("node:24-bookworm");
    expect(file.env).toEqual({ TZ: "UTC" });
    expect(file.setup).toEqual(["pnpm install --frozen-lockfile"]);
    const [types, api, nightly, ios] = file.checks;
    expect(types).toMatchObject({ name: "types", run: "npx tsc --noEmit", image: "node:24-bookworm", where: "image", on: "land", timeoutMs: DEFAULT_CHECK_TIMEOUT_MS });
    expect(api.timeoutMs).toBe(600_000);
    expect(api.services).toEqual([
      {
        name: "postgres",
        image: "postgres:16",
        build: null,
        command: null,
        files: [],
        aliases: [],
        env: { POSTGRES_PASSWORD: "test" },
        ports: [5432],
        health: "pg_isready -U postgres",
        memoryBytes: DEFAULT_CHECK_MEMORY_BYTES,
        cpuMillis: null,
      },
    ]);
    expect(nightly).toMatchObject({ on: "schedule", everyMs: 86_400_000, image: "mcr.microsoft.com/playwright:v1" });
    expect(ios).toMatchObject({ where: "mac", image: null, run: null });
    expect(ios.mac).toMatchObject({ kind: "test", scheme: "App", project: "ios/App.xcodeproj", xcode: "26.3" });
    expect(gatingChecks(file).map((c) => c.name)).toEqual(["types", "api", "ios"]);
    expect(scheduledChecks(file).map((c) => c.name)).toEqual(["nightly"]);
    expect(file.memoryBytes).toBe(DEFAULT_CHECK_MEMORY_BYTES);
    expect(types.memoryBytes).toBe(DEFAULT_CHECK_MEMORY_BYTES);
  });

  it("holds every container to a memory limit: the check's, else the file's, else 3g", () => {
    const file = parseChecks(`
image: i
memory: 2g
checks:
  a: x
  b:
    run: y
    memory: 1500m
    services:
      db: { image: postgres:16, memory: 512m }
      cache: { image: redis:7 }
`);
    expect(file.memoryBytes).toBe(2 * GI);
    const [a, b] = file.checks;
    expect(a.memoryBytes).toBe(2 * GI);
    expect(b.memoryBytes).toBe(1500 * MI);
    expect(b.services.map((s) => s.memoryBytes)).toEqual([512 * MI, 2 * GI]);
    expect(DEFAULT_CHECK_MEMORY_BYTES).toBe(3 * GI);
  });

  it("reads an empty file as no checks", () => {
    expect(parseChecks("").checks).toEqual([]);
    expect(parseChecks("checks: {}\n").checks).toEqual([]);
  });

  it("refuses, saying where, what it could not run", () => {
    expect(() => parseChecks("checks:\n  a: true\n")).toThrow(/checks\.a must be a command or a map/);
    expect(() => parseChecks("checks:\n  a: { run: x }\n")).toThrow(/checks\.a names no image/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, on: schedule }\n")).toThrow(/says not how often/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, timeout: soon }\n")).toThrow(/duration like/);
    expect(() => parseChecks("checks:\n  a: { where: mac }\n")).toThrow(/no mac: block/);
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { kind: test } }\n")).toThrow(/names no scheme or swift_package/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { db: { ports: [1] } } }\n")).toThrow(/services\.db names no image, and no build/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, memory: lots }\n")).toThrow(/checks\.a\.memory is "lots": write a size/);
    expect(() => parseChecks("memory: 4096\nchecks: {}\n")).toThrow(/^memory is "4096"/);
    expect(() => parseChecks("checks: [a]\n")).toThrow(/must be a map of names/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, lane: [1] }\n")).toThrow(/checks\.a\.lane must be a name/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, lane: '  ' }\n")).toThrow(/checks\.a\.lane must be a name/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, on: schedule, every: 1d, lane: l }\n")).toThrow(/runs on a schedule, alone, so it takes no lane/);
    expect(() => parseChecks("a: [")).toThrow(/is not YAML/);
  });
});

// What one product's back-office-ui gate needs (AFK-910): Keycloak built from its own theme's
// Dockerfile, its subjects file mounted, compose's chart from another repo, and the gate's own
// image built with helm, yq and keycloak-config-cli in it.
const BACK_OFFICE_UI = `
checks:
  back-office-ui:
    build: { dockerfile: tools/ci/back-office-ui.Dockerfile }
    run: pnpm test:ui:back-office
    env: { SHOP_CHART: /repos/shop-compose/charts/shop }
    repos:
      shop-compose: main
    services:
      keycloak:
        build:
          context: .
          dockerfile: apps/keycloak-theme/Dockerfile
        command: [start-dev, --import-realm, --http-port=8081]
        files:
          /opt/keycloak/data/import/subjects.json: tools/dev/keycloak/subjects.json
        ports: [8081]
      mailpit:
        image: axllent/mailpit:v1.31.2
        aliases: [shop-mailpit]
        ports: [1025, 8025]
      realm-check:
        build: { repo: shop-compose, ref: 0123456789abcdef0123456789abcdef01234567, dockerfile: tools/Dockerfile }
        command: sleep infinity
`;

// And the till's UI tests: Postgres and the server beside a simulator test.
const TILL_UI = `
checks:
  uitests:
    where: mac
    mac: { kind: test, scheme: ShopUITests, project: shell/ios/Shop.xcodeproj, steps: [pnpm install] }
    env: { SHOP_URL: "http://127.0.0.1:\${SERVER_PORT}" }
    services:
      postgres: { image: "postgres:17", env: { POSTGRES_HOST_AUTH_METHOD: trust }, ports: [5432], health: pg_isready -U postgres }
      server: { build: { dockerfile: Dockerfile }, ports: [3000] }
`;

describe("images built from a repo, and services beside a Mac (AFK-910)", () => {
  it("reads a check whose image and services are built, with another repo mounted", () => {
    const [c] = parseChecks(BACK_OFFICE_UI).checks;
    expect(c.image).toBeNull();
    expect(c.build).toEqual({ repo: null, ref: null, context: ".", dockerfile: "tools/ci/back-office-ui.Dockerfile", target: null, args: {} });
    expect(c.repos).toEqual([{ name: "shop-compose", ref: "main" }]);
    const [keycloak, mailpit, realm] = c.services;
    expect(keycloak).toMatchObject({
      image: null,
      build: { repo: null, context: ".", dockerfile: "apps/keycloak-theme/Dockerfile" },
      command: ["start-dev", "--import-realm", "--http-port=8081"],
      files: [{ target: "/opt/keycloak/data/import/subjects.json", source: "tools/dev/keycloak/subjects.json" }],
    });
    expect(mailpit).toMatchObject({ image: "axllent/mailpit:v1.31.2", build: null, aliases: ["shop-mailpit"] });
    expect(realm.build).toMatchObject({ repo: "shop-compose", ref: "0123456789abcdef0123456789abcdef01234567", dockerfile: "tools/Dockerfile" });
    expect(realm.command).toEqual(["sleep", "infinity"]);
  });

  it("reads a Mac check with services, each with a port the Mac can reach", () => {
    const [c] = parseChecks(TILL_UI).checks;
    expect(c.where).toBe("mac");
    expect(c.services.map((s) => [s.name, s.ports])).toEqual([["postgres", [5432]], ["server", [3000]]]);
    expect(c.services[1].build).toMatchObject({ dockerfile: "Dockerfile", context: "." });
    expect(c.env).toEqual({ SHOP_URL: "http://127.0.0.1:${SERVER_PORT}" });
  });

  it("defaults a build's Dockerfile to its context's", () => {
    const [c] = parseChecks("checks:\n  a: { run: x, build: images/ci }\n").checks;
    expect(c.build).toMatchObject({ context: "images/ci", dockerfile: "images/ci/Dockerfile" });
  });

  it("refuses what it could not build or mount", () => {
    expect(() => parseChecks("checks:\n  a: { run: x, image: i, build: . }\n")).toThrow(/checks\.a names an image and a build/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { k: { image: i, build: . } } }\n")).toThrow(/services\.k names an image and a build/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { k: { build: { context: ../x } } } }\n")).toThrow(/context is "\.\.\/x"/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { k: { build: { repo: other } } } }\n")).toThrow(/builds from other, so it names a ref/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { k: { build: { ref: main } } } }\n")).toThrow(/ref is for a build from another repo/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { k: { image: i, files: { etc/x: a } } } }\n")).toThrow(/absolute path in the container/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, services: { k: { image: i, files: { /x: ../../etc/passwd } } } }\n")).toThrow(/a path inside the repo/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, repos: { other: ../x } }\n")).toThrow(/must be a branch or a commit/);
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { scheme: A }, build: . }\n")).toThrow(/runs on the Mac, which builds no image/);
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { scheme: A }, repos: { b: main } }\n")).toThrow(/runs on the Mac, which mounts no other repo/);
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { scheme: A }, services: { db: { image: p } } }\n")).toThrow(/services\.db names no ports, so nothing on the Mac could reach it/);
  });
});

describe("lanes (AFK-954)", () => {
  const file = parseChecks(
    ["image: i", "checks:", "  a: { run: a, lane: heavy }", "  b: b", "  c: { run: c, lane: light }", "  d: { run: d, lane: heavy }", "  e: { run: e, lane: light }", ""].join("\n"),
  );

  it("groups a lane's checks in the file's order, and leaves a check of no lane alone", () => {
    expect(file.checks.map((c) => c.lane)).toEqual(["heavy", null, "light", "heavy", "light"]);
    expect(lanesOf(file.checks).map((l) => l.map((c) => c.name))).toEqual([["a", "d"], ["b"], ["c", "e"]]);
  });

  it("runs a lane's checks in turn and the lanes side by side, and answers in the checks' order", async () => {
    const live = new Set<string>();
    const together: string[][] = [];
    const out = await inLanes(file.checks, async (c) => {
      live.add(c.name);
      together.push([...live].sort());
      await new Promise((r) => setTimeout(r, c.name === "a" ? 30 : 10));
      live.delete(c.name);
      return c.name.toUpperCase();
    });
    expect(out).toEqual(["A", "B", "C", "D", "E"]);
    // a, b and c start together; d waits for a, and e for c.
    expect(together.slice(0, 3)).toEqual([["a"], ["a", "b"], ["a", "b", "c"]]);
    for (const seen of together) {
      expect(seen.includes("a") && seen.includes("d")).toBe(false);
      expect(seen.includes("c") && seen.includes("e")).toBe(false);
    }
  });

  it("stops the rest at the first end that says so: aborts those running, and begins none of a lane's after it (AFK-2483)", async () => {
    const begun: string[] = [];
    const out = await inLanes(
      file.checks,
      async (c, signal) => {
        begun.push(c.name);
        if (c.name === "b") return "b failed";
        // The others run until they're stopped.
        await new Promise((r) => (signal.aborted ? r(null) : signal.addEventListener("abort", r, { once: true })));
        return `${c.name} stopped: ${signal.reason}`;
      },
      {
        stops: (o, c) => (o === "b failed" ? `${c.name} failed first` : null),
        stopped: async (c, why) => `${c.name} never began: ${why}`,
      },
    );
    expect(out).toEqual(["a stopped: b failed first", "b failed", "c stopped: b failed first", "d never began: b failed first", "e never began: b failed first"]);
    expect(begun.sort()).toEqual(["a", "b", "c"]);
  });

  it("runs every check to its end where no end stops the rest (AFK-2483)", async () => {
    const out = await inLanes(file.checks, async (c, signal) => `${c.name} ${signal.aborted ? "stopped" : "ran"}`, { stops: () => null, stopped: async (c) => `${c.name} never began` });
    expect(out).toEqual(["a ran", "b ran", "c ran", "d ran", "e ran"]);
  });
});

describe("helpers", () => {
  it("reads durations", () => {
    expect(parseDuration("90s", "t")).toBe(90_000);
    expect(parseDuration("2h", "t")).toBe(7_200_000);
    expect(parseDuration(30, "t")).toBe(30_000);
  });
  it("reads sizes as Docker does, binary whatever the spelling", () => {
    expect(parseMemory("512m", "t")).toBe(512 * MI);
    expect(parseMemory("1.5g", "t")).toBe(1.5 * GI);
    expect(parseMemory("2Gi", "t")).toBe(2 * GI);
    expect(parseMemory("256MiB", "t")).toBe(256 * MI);
    expect(() => parseMemory("32m", "t")).toThrow(/at least 64m/);
  });
  it("reads CPUs as Kubernetes does, and falls back on the file's (AFK-812)", () => {
    expect(parseCpu(2, "t")).toBe(2000);
    expect(parseCpu("0.5", "t")).toBe(500);
    expect(parseCpu("250m", "t")).toBe(250);
    expect(() => parseCpu("lots", "t")).toThrow(/write CPUs like/);
    const file = parseChecks("image: a\ncpu: 1\nchecks:\n  x: { run: 'true', cpu: 2, services: { s: { image: b } } }\n  y: 'true'\n");
    expect(file.cpuMillis).toBe(1000);
    expect(file.checks.map((c) => c.cpuMillis)).toEqual([2000, 1000]);
    expect(file.checks[0].services[0].cpuMillis).toBe(1000);
    expect(parseChecks("image: a\nchecks:\n  y: 'true'\n").checks[0].cpuMillis).toBeNull();
  });
  it("names a service's variables", () => {
    expect(envName("redis-cache")).toBe("REDIS_CACHE");
  });
});

describe("a check's readings (AFK-10240)", () => {
  it("reads readings: as one file's path in the repo, on a landing's check and a scheduled one, and leaves a check without it declaring none", () => {
    const file = parseChecks("image: a\nchecks:\n  gate: { run: x, readings: ./eval/readings.json }\n  nightly: { run: x, on: schedule, every: 1d, readings: r.json }\n  pooled: { run: x, pod: quick, readings: p.json }\n  t: y\n");
    expect(file.checks.map((c) => [c.name, c.readings ?? null])).toEqual([
      ["gate", "eval/readings.json"],
      ["nightly", "r.json"],
      ["pooled", "p.json"],
      ["t", null],
    ]);
  });

  it("refuses it on a Mac or a sharded check, and a path out of the repo, a directory or none, naming the check", () => {
    expect(() => parseChecks("checks:\n  n: { where: mac, mac: { kind: build, scheme: A }, readings: r.json }\n")).toThrow("checks.n runs on the Mac, which hands no readings back, so it takes no readings");
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, shards: 2, readings: r.json }\n")).toThrow("checks.n is sharded, and each shard would write readings of its own, so it takes no readings");
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, readings: ../r.json }\n")).toThrow('checks.n.readings has "../r.json"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, readings: /tmp/r.json }\n")).toThrow('checks.n.readings has "/tmp/r.json"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, readings: out/ }\n")).toThrow('checks.n.readings has "out/"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, readings: [a, b] }\n")).toThrow("checks.n.readings must be the path of the readings file it writes");
  });
});

describe("a check's test report (AFK-3086)", () => {
  it("reads report: as one file's path in the repo, and leaves a check without it declaring none", () => {
    const file = parseChecks("image: a\nchecks:\n  suite: { run: x, report: ./reports/vitest.json }\n  t: y\n");
    expect(file.checks.map((c) => [c.name, c.report])).toEqual([
      ["suite", "reports/vitest.json"],
      ["t", null],
    ]);
  });

  it("refuses it on a scheduled or a Mac check, and a path out of the repo, a directory or none", () => {
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, on: schedule, every: 1d, report: r.json }\n")).toThrow("checks.n runs on a schedule, with no landing to read a report for, so it takes no report");
    expect(() => parseChecks("checks:\n  n: { where: mac, mac: { kind: build, scheme: A }, report: r.json }\n")).toThrow("checks.n runs xcodebuild or swift test on the Mac, which hands no report back (a journey check does), so it takes no report");
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, report: ../r.json }\n")).toThrow('has "../r.json"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, report: /tmp/r.json }\n")).toThrow('has "/tmp/r.json"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, report: reports/ }\n")).toThrow('has "reports/"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, report: [a, b] }\n")).toThrow("checks.n.report must be the path");
  });

  it("is declared by afk's suite, run as one pod of nine workers, as vitest's json report beside its default reporter", async () => {
    const { readFileSync } = await import("node:fs");
    const checks = parseChecks(readFileSync(".afk/checks.yaml", "utf8")).checks;
    const suite = checks.find((c) => c.name === "suite")!;
    const types = checks.find((c) => c.name === "types")!;
    // One check in one pod, at AFK-5534's shape, AFK-12866's memory and AFK-11527's CPUs and nine workers, with the app's paths (Verification standard 1.2.11, AFK-4130):
    // in no lane, nor e2e, so all start at once and the cell's quota decides how many run (AFK-4126).
    expect(checks.filter((c) => /^suite-/.test(c.name))).toEqual([]);
    expect(suite.shards).toBeNull();
    expect(checks.filter((c) => c.lane !== null).map((c) => c.name)).toEqual([]);
    expect(suite.report).toBe("test-results/vitest.json");
    expect(suite.run).toContain("--reporter=default");
    expect(suite.run).toContain(`--outputFile.json=${suite.report}`);
    expect(suite.run).not.toContain("--shard");
    expect(suite.paths).toEqual(types.paths);
    expect([suite.memoryBytes, suite.cpuMillis]).toEqual([Math.round(13.4 * 1024 ** 3), 9700]);
    expect(suite.run).toContain("--maxWorkers=9");
    // It makes its own pool: a need would cost each a pod's start on the landing's longest path (AFK-4130).
    expect(suite.needs).toEqual([]);
    expect(checks.find((c) => c.name === "e2e")!.shards).toBeNull();
  });
});

describe("whether a check runs a test runner (AFK-4943)", () => {
  it.each([
    ["pnpm test:api", true],
    ["npm run test:unit", true],
    ["pnpm test", true],
    ["go test ./...", true],
    ["cargo test --workspace", true],
    ["swift test", true],
    ["bundle exec rspec", true],
    ["python -m pytest -q", true],
    ["./node_modules/.bin/jest --ci", true],
    ["npx playwright test", true],
    ["sh scripts/cpu-use.sh 'corepack pnpm exec vitest run --project guards'", true],
    ["sh scripts/cpu-use.sh 'node node_modules/vitest/vitest.mjs run --config src/lib/guardrails/vitest.config.mts'", true],
    ['for m in mods/*/; do terraform -chdir="$m" init && terraform -chdir="$m" test || exit 1; done', true],
    ["npx tsc --noEmit", false],
    ["sh scripts/cpu-use.sh 'corepack pnpm exec next typegen && node scripts/typecheck.mjs app'", false],
    ['[ -d "${m}tests" ] && test -f x && echo test', false],
    ["pnpm lint", false],
    ["terraform validate", false],
  ])("reads %s as %s", (run, runner) => {
    expect(runsTestRunner({ run, report: null })).toBe(runner);
  });

  it("reads a check that declares report: as one, and a check with no command as none", () => {
    expect(runsTestRunner({ run: "corepack pnpm e2e", report: "test-results/e2e.json" })).toBe(true);
    expect(runsTestRunner({ run: null, report: null })).toBe(false);
  });

  it("finds afk's own: every gating check that runs one declares report: (Verification standard 1.2.8)", async () => {
    const { readFileSync } = await import("node:fs");
    // A scheduled check, afk's `e2e` since AFK-5518, gates no landing and may declare no report:.
    const checks = gatingChecks(parseChecks(readFileSync(".afk/checks.yaml", "utf8")));
    const runners = checks.filter((c) => runsTestRunner({ run: c.run, report: null })).map((c) => c.name);
    // The suite runs vitest through scripts/suite-select/run.mts (AFK-11886), so its command names no runner; it declares report: all the same.
    expect(runners.sort()).toEqual(["charts", "copies", "guardrails", "guards", "kube", "mac-suite", "terraform"]);
    expect(checks.find((c) => c.name === "suite")?.report).toBe("test-results/vitest.json");
    // clock-skew runs vitest from its script, with the clock moved, so declares no report: its files' times aren't the suite's (AFK-3207).
    expect(checks.filter((c) => !runsTestRunner(c)).map((c) => c.name).sort()).toEqual(["charts-pool", "clock-skew", "diagrams", "kube-bins", "mac-types", "pool", "reach", "terraform-providers", "types"]);
    expect(checks.filter((c) => runsTestRunner(c) && c.report === null)).toEqual([]);
    // Each writes a file of its own, which the checks of pod quick, sharing /work, never read.
    expect(checks.filter((c) => ["guards", "guardrails", "copies", "mac-suite", "charts", "terraform"].includes(c.name)).map((c) => [c.name, c.report])).toEqual([
      ["guardrails", "test-results/guardrails.json"],
      ["guards", "test-results/guards.json"],
      ["copies", "test-results/copies.json"],
      ["mac-suite", "test-results/mac-suite.json"],
      ["charts", "test-results/charts.json"],
      ["terraform", "test-results/terraform.xml"],
    ]);
    // A vitest check times each file whole, through AFK-3897's reporter, beside vitest's default output.
    for (const c of checks.filter((c) => /\bvitest run\b/.test(c.run ?? ""))) {
      const runs = c.run!.match(/vitest run [^;']*/g)!;
      for (const r of runs) expect(r).toContain(`--reporter=default --reporter=./scripts/vitest-json-report.mts --outputFile.json=${c.report}`);
    }
    // terraform test writes JUnit per module, each suite named from the repo root, merged whether or not a module passed.
    const terraform = checks.find((c) => c.name === "terraform")!;
    expect(terraform.run).toContain('test -junit-xml=');
    expect(terraform.run).toContain('file=\\"$m\\1\\"');
    expect(terraform.run).toContain(`> ${terraform.report}; [ $s = 0 ] && sh deploy/terraform/check-aws.sh`);
  });
});

describe("files a check hands back (AFK-2564)", () => {
  it("reads hands_back: as globs, the first naming what it hands back, and leaves a check without it handing none back", () => {
    const file = parseChecks('image: a\nchecks:\n  gen: { run: x, hands_back: [gen, "!gen/**/graders/**", ./out.json] }\n  t: y\n');
    expect(file.checks.map((c) => [c.name, c.handsBack])).toEqual([
      ["gen", ["gen", "!gen/**/graders/**", "out.json"]],
      ["t", null],
    ]);
  });

  it("refuses it on a scheduled or a Mac check, starting with an exclusion, a bare !, and a path out of the repo", () => {
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, on: schedule, every: 1d, hands_back: [g] }\n")).toThrow("checks.n runs on a schedule, with no landing to hand files back to, so it takes no hands_back");
    expect(() => parseChecks("checks:\n  n: { where: mac, mac: { kind: build, scheme: A }, hands_back: [g] }\n")).toThrow("checks.n runs on the Mac, which hands no files back");
    expect(() => parseChecks('image: a\nchecks:\n  n: { run: x, hands_back: ["!g"] }\n')).toThrow("starts with an exclusion");
    expect(() => parseChecks('image: a\nchecks:\n  n: { run: x, hands_back: [g, "!"] }\n')).toThrow("has a bare !");
    expect(() => parseChecks('image: a\nchecks:\n  n: { run: x, hands_back: [g, "!../x"] }\n')).toThrow('has "!../x"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, hands_back: [/etc] }\n")).toThrow('has "/etc"');
  });

  it("is declared by afk's own `copies` check, owning the eval suite's generated half, its command-mode twins and the tool baseline, never a grader or a run's report", async () => {
    const { readFileSync } = await import("node:fs");
    const { ownedBy } = await import("./hand-back");
    const copies = parseChecks(readFileSync(new URL("../../.afk/checks.yaml", import.meta.url), "utf8")).checks.find((c) => c.name === "copies")!;
    const owned = ownedBy(copies.handsBack!);
    expect(owned("plugin/afk/evals/do-todo-land/_tools.json")).toBe(true);
    expect(owned("src/lib/tools/tool-inputs.baseline.json")).toBe(true);
    expect(owned("plugin/afk/evals/do-todo-land/graders/rubric.md")).toBe(false);
    expect(owned("plugin/afk/evals/results/x.json")).toBe(false);
    expect(owned("plugin/afk/skills/do-todo/SKILL.md")).toBe(false);
    // The command-mode twins are generated whole, graders included (AFK-7506).
    expect(owned("plugin/afk/evals-by-command/do-todo-small-change/graders/files-nothing.md")).toBe(true);
    expect(owned("plugin/afk/evals-by-command/afk-tool/agents.json")).toBe(true);
    expect(owned("plugin/afk/evals-by-command/results/x.json")).toBe(false);
  });
});

describe("paths a check declares (AFK-2435)", () => {
  const FILE = `
image: alpine:3
shared: [package.json, "config/*.json"]
checks:
  web: { run: pnpm test:web, paths: ["src/**", "./web"] }
  docs: { run: pnpm lint:docs, paths: "*.md" }
  types: npx tsc --noEmit
`;

  it("reads paths and shared globs, and leaves a check that declares none to always run", () => {
    const file = parseChecks(FILE);
    expect(file.shared).toEqual(["package.json", "config/*.json"]);
    expect(file.checks.map((c) => [c.name, c.paths])).toEqual([
      ["web", ["src/**", "web"]],
      ["docs", ["*.md"]],
      ["types", null],
    ]);
    expect(parseChecks("checks:\n  a: { run: x, image: y }\n").shared).toEqual([]);
  });

  it("refuses paths on a scheduled check, an empty list, and a path that climbs out of the repo", () => {
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, on: schedule, every: 1d, paths: [src] }\n")).toThrow("checks.n runs on a schedule, on main, so it takes no paths");
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, paths: [] }\n")).toThrow("checks.n.paths is empty");
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, paths: [../x] }\n")).toThrow('has "../x"');
    expect(() => parseChecks("image: a\nchecks:\n  n: { run: x, paths: [/etc] }\n")).toThrow('has "/etc"');
    expect(() => parseChecks("image: a\nshared: [1]\nchecks: {}\n")).toThrow("shared must be a glob or a list of them");
  });

  const run = (changed: string[]) => {
    const file = parseChecks(FILE);
    const { run, skipped } = checksToRun(file, gatingChecks(file), changed);
    return { run: run.map((c) => c.name), skipped: skipped.map((s) => [s.check.name, s.why]) };
  };

  it("runs a declaring check only where the change touches one of its globs, and says why it skipped one", () => {
    expect(run(["src/lib/a.ts"])).toEqual({
      run: ["web", "types"],
      skipped: [["docs", "declares *.md, and this landing touches none of it: it changes src/lib/a.ts"]],
    });
    // A bare directory is everything under it; `*` stays within a directory.
    expect(run(["web/index.html", "README.md"]).run).toEqual(["web", "docs", "types"]);
    expect(run(["docs/guide.md"]).run).toEqual(["types"]);
    expect(run(["mac-agent/a.mts", "b", "c", "d", "e", "f", "g"]).skipped[0][1]).toBe(
      "declares src/**, web, and this landing touches none of it: it changes mac-agent/a.mts, b, c, d, e and 2 more",
    );
  });

  it("runs every check for a change to the checks file, any lockfile or a shared path", () => {
    for (const p of [".afk/checks.yaml", "pnpm-lock.yaml", "sub/package-lock.json", "go.sum", "Cargo.lock", "flake.lock", "package.json", "config/app.json"]) {
      expect([p, run([p, "docs/x.txt"]).run]).toEqual([p, ["web", "docs", "types"]]);
    }
    // `shared:` globs match as written: config/*.json reaches no deeper.
    expect(run(["config/deep/app.json"]).run).toEqual(["types"]);
  });

  it("is read from the paths alone, the same for the same change, whatever their order", () => {
    const a = run(["docs/a.md", "src/b.ts"]);
    expect(run(["src/b.ts", "docs/a.md"]).run).toEqual(a.run);
    expect(run(["docs/a.md", "src/b.ts"])).toEqual(a);
  });

  it("skips nothing where no check declares paths, and treats an empty shared: as none", () => {
    const file = parseChecks("image: a\nchecks:\n  one: x\n  two: y\n");
    expect(checksToRun(file, file.checks, ["anything"]).run.map((c) => c.name)).toEqual(["one", "two"]);
    const scoped = parseChecks("image: a\nchecks:\n  one: { run: x, paths: src }\n");
    expect(checksToRun(scoped, scoped.checks, ["docs/a"]).skipped).toHaveLength(1);
  });
});

describe("a journey check on the simulator (AFK-1858)", () => {
  it("reads the product's command, the simulator's device type, Appium and its report", () => {
    const file = parseChecks(`checks:
  journeys:
    where: mac
    mac: { kind: journey, scheme: App, project: ios/App.xcodeproj, device: iPhone 17, appium: true, steps: [pnpm install] }
    run: node e2e/journeys.mjs
    report: e2e/report.json
    env: { API: "http://\${API_HOST}:\${API_PORT}" }
    services:
      api: { image: node:24, ports: [8080] }
`);
    const [j] = file.checks;
    expect(j).toMatchObject({ where: "mac", run: "node e2e/journeys.mjs", report: "e2e/report.json", image: null });
    expect(j.mac).toMatchObject({ kind: "journey", scheme: "App", project: "ios/App.xcodeproj", steps: ["pnpm install"], journey: { device: "iPhone 17", appium: true } });
    expect(gatingChecks(file).map((c) => c.name)).toEqual(["journeys"]);
    // Appium is asked for, never assumed.
    expect(parseChecks("checks:\n  j: { where: mac, mac: { kind: journey, scheme: A, device: iPhone 17 }, run: x }\n").checks[0].mac!.journey).toEqual({ device: "iPhone 17", appium: false });
    // A build or test check has no journey.
    expect(parseChecks("checks:\n  t: { where: mac, mac: { scheme: A } }\n").checks[0].mac!.journey).toBeNull();
  });

  it("refuses one with no command, no device, or a Swift package, and a device or Appium on any other kind", () => {
    expect(() => parseChecks("checks:\n  j: { where: mac, mac: { kind: journey, scheme: A, device: iPhone 17 } }\n")).toThrow("checks.j is a journey check with nothing to run");
    expect(() => parseChecks("checks:\n  j: { where: mac, mac: { kind: journey, scheme: A }, run: x }\n")).toThrow("checks.j.mac is a journey check but names no device");
    expect(() => parseChecks("checks:\n  j: { where: mac, mac: { kind: journey, scheme: A, device: iPhone 17, swift_package: P }, run: x }\n")).toThrow("takes no swift_package");
    expect(() => parseChecks("checks:\n  j: { where: mac, mac: { kind: journey, device: iPhone 17 }, run: x }\n")).toThrow("checks.j.mac names no scheme");
    expect(() => parseChecks("checks:\n  j: { where: mac, mac: { kind: journey, scheme: A, device: iPhone 17, appium: yes please }, run: x }\n")).toThrow("checks.j.mac.appium is true or false");
    expect(() => parseChecks("checks:\n  t: { where: mac, mac: { kind: test, scheme: A, device: iPhone 17 } }\n")).toThrow("names a device or appium, which only a journey check takes");
    expect(() => parseChecks("checks:\n  t: { where: mac, mac: { kind: run, scheme: A } }\n")).toThrow("checks.t.mac.kind is build, test or journey");
  });
});

describe("needs and a check's keep (AFK-4127)", () => {
  const GRAPH = ["image: i", "checks:", "  build: { run: b, keep: [.next/standalone, /cache/pool] }", "  test: { run: t, needs: build }", "  lint: l", ""].join("\n");

  it("reads needs: and a check's keep:", () => {
    const file = parseChecks(GRAPH);
    expect(file.checks.map((c) => [c.name, c.needs, c.keep])).toEqual([
      ["build", [], [".next/standalone", "/cache/pool"]],
      ["test", ["build"], []],
      ["lint", [], []],
    ]);
  });

  it("refuses a need it can't follow, saying where", () => {
    const refuses = (checks: string[], why: string) => expect(() => parseChecks(["image: i", "checks:", ...checks.map((c) => `  ${c}`), ""].join("\n"))).toThrow(why);
    refuses(["a: { run: a, needs: [nope] }"], "checks.a.needs names nope, which is no check of this file");
    refuses(["a: { run: a, needs: [a] }"], "checks.a.needs names the check itself");
    refuses(["a: { run: a, needs: [b, b] }", "b: b"], "checks.a.needs names b twice");
    refuses(["a: { run: a, needs: [n] }", "n: { run: n, on: schedule, every: 1d }"], "checks.a.needs names n, which runs on a schedule, not on a landing");
    refuses(["n: { run: n, on: schedule, every: 1d, needs: [a] }", "a: a"], "checks.n runs on a schedule, alone, so it takes no needs");
    refuses(["n: { run: n, on: schedule, every: 1d, keep: [x] }"], "checks.n runs on a schedule, alone, with no check to keep paths for, so it takes no keep");
    refuses(["a: { run: a, keep: [../x] }"], `checks.a.keep's "../x" is not a path in the checkout or under /cache`);
    refuses(["a: { run: a, keep: [x] }", "b: { run: c, keep: [x] }", "c: { run: c, needs: [a, b] }"], "checks.c.needs names a and b, which both keep x");
  });

  it("refuses a loop through needs, and through needs and a lane's order, naming it", () => {
    const loop = (checks: string[]) => () => parseChecks(["image: i", "checks:", ...checks.map((c) => `  ${c}`), ""].join("\n"));
    expect(loop(["a: { run: a, needs: [b] }", "b: { run: b, needs: [a] }"])).toThrow("checks wait on each other in a loop, through needs and lanes: a → b → a");
    // d follows c in lane x, so c can't need d.
    expect(loop(["c: { run: c, lane: x, needs: [d] }", "d: { run: d, lane: x }"])).toThrow("loop, through needs and lanes: c → d → c");
    expect(loop(["c: { run: c, lane: x }", "d: { run: d, lane: x, needs: [c] }"])).not.toThrow();
  });

  it("refuses a Mac check that needs one that keeps, and a keep on a Mac check", () => {
    const mac = "m: { where: mac, mac: { scheme: App }, needs: [build] }";
    expect(() => parseChecks(["image: i", "checks:", "  build: { run: b, keep: [x] }", `  ${mac}`, ""].join("\n"))).toThrow("checks.m runs on the Mac, which gets no paths kept, so it can't need build, which keeps x");
    expect(() => parseChecks(["image: i", "checks:", "  build: b", `  ${mac}`, ""].join("\n"))).not.toThrow();
    expect(() => parseChecks(["image: i", "checks:", "  m: { where: mac, mac: { scheme: App }, keep: [x] }", ""].join("\n"))).toThrow("checks.m runs on the Mac, which keeps nothing for other checks, so it takes no keep");
  });

  it("runs a check's needs wherever it runs, whatever their paths, and theirs", () => {
    const file = parseChecks(["image: i", "checks:", "  pool: { run: p, paths: [db] }", "  build: { run: b, paths: [web], needs: [pool] }", "  test: { run: t, paths: [src], needs: [build] }", "  docs: { run: d, paths: [docs] }", ""].join("\n"));
    const { run, skipped } = checksToRun(file, gatingChecks(file), ["src/a.ts"]);
    expect(run.map((c) => c.name)).toEqual(["pool", "build", "test"]);
    expect(skipped.map((s) => s.check.name)).toEqual(["docs"]);
  });

  const reading = { passed: (o: string) => o.endsWith("passed"), ended: (o: string) => o.split(" ").at(-1)! };
  const settled = new Promise((r) => setTimeout(r, 5));

  it("starts a check once its needs have passed, handing it over at once to wait", async () => {
    const file = parseChecks(GRAPH);
    const events: string[] = [];
    const out = await inLanes(
      file.checks,
      async (c, signal, needs) => {
        events.push(`${c.name} handed`);
        if (needs.names.length > 0) {
          const held = await needs.wait(signal);
          if (held) return `${c.name} ${JSON.stringify(held)}`;
        }
        events.push(`${c.name} runs`);
        if (c.name === "build") await settled;
        events.push(`${c.name} ends`);
        return `${c.name} passed`;
      },
      undefined,
      reading,
    );
    expect(out).toEqual(["build passed", "test passed", "lint passed"]);
    expect(events.indexOf("test handed")).toBeLessThan(events.indexOf("build ends"));
    expect(events.indexOf("test runs")).toBeGreaterThan(events.indexOf("build ends"));
  });

  it("skips a check whose need failed or was stopped, saying which, ahead of the landing's stop", async () => {
    const file = parseChecks(GRAPH);
    for (const end of ["failed", "stopped"]) {
      const out = await inLanes(
        file.checks,
        async (c, signal, needs) => {
          if (needs.names.length > 0) {
            const held = await needs.wait(signal);
            return held ? `${c.name} ${JSON.stringify(held)}` : `${c.name} ran`;
          }
          return c.name === "build" ? `build ${end}` : "lint passed";
        },
        { stops: (o) => (o === "build failed" ? "build failed first" : null), stopped: async (c, why) => `${c.name} never began: ${why}` },
        reading,
      );
      expect(out[1]).toBe(`test ${JSON.stringify({ skip: `build ${end}` })}`);
    }
  });

  it("stops a check still waiting where another check fails first", async () => {
    const file = parseChecks(GRAPH);
    const out = await inLanes(
      file.checks,
      async (c, signal, needs) => {
        if (needs.names.length > 0) {
          const held = await needs.wait(signal);
          return held ? `${c.name} ${JSON.stringify(held)}` : `${c.name} ran`;
        }
        if (c.name === "lint") return "lint failed";
        await new Promise((r) => (signal.aborted ? r(null) : signal.addEventListener("abort", r, { once: true })));
        return "build stopped";
      },
      { stops: (o) => (o === "lint failed" ? "lint failed first" : null), stopped: async (c, why) => `${c.name} never began: ${why}` },
      reading,
    );
    // It is stopped as lint fails, while build still runs: lint's failure is why, as for any check yet to end.
    expect(out).toEqual(["build stopped", `test ${JSON.stringify({ stop: "lint failed first" })}`, "lint failed"]);
  });

  it("orders a check after its needs where the place reads no outcomes, as Colima does", async () => {
    const file = parseChecks(GRAPH);
    const order: string[] = [];
    await inLanes(file.checks, async (c) => {
      order.push(`${c.name} starts`);
      if (c.name === "build") await settled;
      order.push(`${c.name} ends`);
      return c.name;
    });
    expect(order.indexOf("test starts")).toBeGreaterThan(order.indexOf("build ends"));
  });

  it("still runs a lane's checks in turn beside needs", async () => {
    const file = parseChecks(["image: i", "checks:", "  a: { run: a, lane: x }", "  b: { run: b, lane: x }", "  c: { run: c, needs: [a] }", ""].join("\n"));
    const order: string[] = [];
    await inLanes(
      file.checks,
      async (c, signal, needs) => {
        if (needs.names.length > 0) await needs.wait(signal);
        order.push(`${c.name} starts`);
        await settled;
        order.push(`${c.name} ends`);
        return `${c.name} passed`;
      },
      undefined,
      reading,
    );
    expect(order.indexOf("b starts")).toBeGreaterThan(order.indexOf("a ends"));
    expect(order.indexOf("c starts")).toBeGreaterThan(order.indexOf("a ends"));
  });
});

describe("a check's key (AFK-4128)", () => {
  const parse = (checks: string[]) => parseChecks(["image: i", "checks:", ...checks.map((c) => `  ${c}`), ""].join("\n"));

  it("reads key: as globs on a check that keeps, and none elsewhere", () => {
    const file = parse(["build: { run: b, keep: [.next/standalone], key: [src/**, next.config.ts] }", "lint: l"]);
    expect(file.checks.map((c) => [c.name, c.key])).toEqual([
      ["build", ["src/**", "next.config.ts"]],
      ["lint", null],
    ]);
  });

  it("refuses a key on a check that keeps nothing, saying a check that only judges always runs", () => {
    expect(() => parse(["lint: { run: l, key: [src/**] }"])).toThrow(
      "checks.lint keeps nothing, so it takes no key: a check that only judges always runs where its paths say, and only what a check makes is reused",
    );
  });

  it("refuses a key on a check that hands files back or reads another repo, and a bad glob", () => {
    expect(() => parse(["g: { run: g, keep: [x], key: [src], hands_back: [gen] }"])).toThrow("checks.g hands files back, which a reused check never would, so it takes no key");
    expect(() => parse(["g: { run: g, keep: [x], key: [src], repos: { other: main } }"])).toThrow("checks.g reads other repos, which its key can't name, so it takes no key");
    expect(() => parse(["g: { run: g, keep: [x], key: [../up] }"])).toThrow("checks.g.key");
  });

  it("refuses a key on a check one of whose needs declares none, since that need's output is bound by no key", () => {
    expect(() => parse(["pool: { run: p, keep: [/cache/pool] }", "build: { run: b, keep: [out], key: [src], needs: [pool] }"])).toThrow(
      "checks.build declares a key, but its need pool declares none, so what pool makes for it is bound by no key",
    );
    expect(() => parse(["pool: { run: p, keep: [/cache/pool], key: [migrations] }", "build: { run: b, keep: [out], key: [src], needs: [pool] }"])).not.toThrow();
    // An unkeyed check may still need a keyed one.
    expect(() => parse(["pool: { run: p, keep: [/cache/pool], key: [migrations] }", "test: { run: t, needs: [pool] }"])).not.toThrow();
  });
});

describe("a check run as shards (AFK-4129)", () => {
  const file = parseChecks("image: i\nchecks:\n  types: tsc\n  suite: { run: 'vitest run --shard=$AFK_SHARD/$AFK_SHARDS', shards: 3, report: r.json }\n");

  it("reads shards: N, and a place runs the check as N copies side by side, each told which it is", () => {
    expect(file.checks.map((c) => c.shards)).toEqual([null, 3]);
    const run = shardsOf(file.checks);
    expect(run.map((c) => checkLabel(c))).toEqual(["types", "suite 1 of 3", "suite 2 of 3", "suite 3 of 3"]);
    expect(run.map((c) => [c.name, c.report])).toEqual([["types", null], ["suite", "r.json"], ["suite", "r.json"], ["suite", "r.json"]]);
    expect(run.slice(1).map((c) => checkEnv(file, c))).toEqual([1, 2, 3].map((n) => expect.objectContaining({ AFK_CHECK: "suite", AFK_SHARD: String(n), AFK_SHARDS: "3" })));
    expect(checkEnv(file, run[0]).AFK_SHARD).toBeUndefined();
    // No lane holds them: each is a group of its own, so they run side by side.
    expect(lanesOf(run).map((l) => l.length)).toEqual([1, 1, 1, 1]);
  });

  it("refuses shards it couldn't run: not a whole number from 2 to 32, beside a lane or hands_back, or on the Mac", () => {
    for (const n of ["1", "33", "2.5", "'3'"]) expect(() => parseChecks(`image: i\nchecks:\n  a: { run: x, shards: ${n} }\n`)).toThrow(/checks\.a\.shards is how many copies run side by side: a whole number from 2 to 32/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, shards: 2, lane: heavy }\n")).toThrow(/names a lane, whose checks run in turn, and shards, which run side by side/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, shards: 2, hands_back: gen }\n")).toThrow(/its shards would hand back the same files/);
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { scheme: App }, shards: 2 }\n")).toThrow(/runs on the Mac, which runs no shards/);
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, shards: 2, keep: [out] }\n")).toThrow(/its shards would keep the same paths, so it takes no keep/);
  });

  it("starts a check that needs a sharded one once every shard has passed, and skips it where one didn't (AFK-4127)", async () => {
    const graph = parseChecks("image: i\nchecks:\n  suite: { run: s, shards: 3 }\n  after: { run: a, needs: [suite] }\n");
    const reading = { passed: (o: string) => o.endsWith("passed"), ended: (o: string) => o.split(" ").at(-1)! };
    for (const failing of [null, 2]) {
      const order: string[] = [];
      const out = await inLanes(
        shardsOf(graph.checks),
        async (c, signal, needs) => {
          if (needs.names.length > 0) {
            const held = await needs.wait(signal);
            order.push(`${c.name} ${held ? JSON.stringify(held) : "runs"}`);
            return held ? `${c.name} skipped` : `${c.name} passed`;
          }
          await new Promise((r) => setTimeout(r, 5 * c.shard!.index));
          order.push(`${checkLabel(c)} ends`);
          return c.shard!.index === failing ? `${checkLabel(c)} failed` : `${checkLabel(c)} passed`;
        },
        undefined,
        reading,
      );
      if (failing === null) {
        expect(order.at(-1)).toBe("after runs");
        expect(out.at(-1)).toBe("after passed");
      } else {
        expect(order.at(-1)).toBe(`after ${JSON.stringify({ skip: "suite failed" })}`);
        expect(order.indexOf("suite 3 of 3 ends")).toBeLessThan(order.length - 1);
      }
    }
  });
});

describe("a check that runs no setup (AFK-4130)", () => {
  it("reads setup: false, and leaves every other check running setup", () => {
    const file = parseChecks("image: i\nsetup: [install]\nchecks:\n  lint: { run: x, setup: false }\n  t: y\n  u: { run: z, setup: true }\n");
    expect(file.checks.map((c) => [c.name, c.setup])).toEqual([
      ["lint", false],
      ["t", undefined],
      ["u", undefined],
    ]);
  });

  it("takes needs, keep and a key beside it (AFK-5108)", () => {
    const file = parseChecks("image: i\nsetup: [install]\nchecks:\n  cache: { run: x, setup: false, keep: [/cache/p], key: [lock] }\n  t: { run: y, setup: false, needs: [cache] }\n");
    expect(file.checks.map((c) => [c.name, c.setup, c.needs, c.keep, c.key])).toEqual([
      ["cache", false, [], ["/cache/p"], ["lock"]],
      ["t", false, ["cache"], [], null],
    ]);
  });

  it("refuses it on the Mac, and anything but true or false", () => {
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { scheme: App }, setup: false }\n")).toThrow("checks.a runs on the Mac, where no setup runs, so it takes no setup: false");
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, setup: [other] }\n")).toThrow("checks.a.setup is false");
  });
});

describe("a check that names its architecture (AFK-6471)", () => {
  it("reads arch: arm64 or amd64, leaves it off a check naming none, and carries it to the cell's task", () => {
    const file = parseChecks("image: i\nchecks:\n  shots: { run: x, arch: arm64 }\n  build: { run: y, arch: amd64 }\n  t: z\n");
    expect(file.checks.map((c) => c.arch)).toEqual(["arm64", "amd64", undefined]);
    expect("arch" in file.checks[2]).toBe(false);
    const task = (check: (typeof file.checks)[number]) => checkArgs({ clientId: "c", runId: "0a1b2c3d4e", file, check, env: {}, tree: "t", repos: [] });
    expect(task(file.checks[0]).arch).toBe("arm64");
    expect("arch" in task(file.checks[2])).toBe(false);
  });

  it("refuses any other architecture, one on the Mac, and a pod whose checks name different ones", () => {
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, arch: x86_64 }\n")).toThrow("checks.a.arch is the CPU its pod needs: arm64 or amd64");
    expect(() => parseChecks("checks:\n  a: { where: mac, mac: { scheme: App }, arch: arm64 }\n")).toThrow("checks.a runs on the Mac, whose CPU afk doesn't pick, so it takes no arch");
    expect(() => parseChecks("image: i\nchecks:\n  a: { run: x, pod: quick, arch: arm64 }\n  b: { run: y, pod: quick }\n")).toThrow("checks.b and checks.a share pod quick, which runs on one CPU, but name different archs");
    expect(parseChecks("image: i\nchecks:\n  a: { run: x, pod: quick, arch: arm64 }\n  b: { run: y, pod: quick, arch: arm64 }\n").checks).toHaveLength(2);
  });
});

describe("afk's own checks as a graph (AFK-4130)", () => {
  it("makes PGlite's pool once in each pod that needs it, and installs nothing for diagrams or terraform", async () => {
    const { readFileSync } = await import("node:fs");
    const checks = parseChecks(readFileSync(".afk/checks.yaml", "utf8")).checks;
    const pool = checks.find((c) => c.name === "pool")!;
    expect(pool.keep).toEqual(["/cache/pglite-pool"]);
    // A pod's check declares no key (AFK-5293): what it keeps stays in its pod.
    expect(pool.key).toBeNull();
    expect(pool.run).toContain("scripts/pglite-pool.mts /cache/pglite-pool");
    expect(checks.filter((c) => c.needs.includes("pool")).map((c) => [c.name, c.env.AFK_PGLITE_KEPT, c.pod])).toEqual([
      ["guards", "/cache/pglite-pool", "quick"],
      ["mac-suite", "/cache/pglite-pool", "quick"],
    ]);
    // Its twin makes the same pool in pod charts-skew, whose checks need only their own pod's (AFK-11527).
    const twin = checks.find((c) => c.name === "charts-pool")!;
    expect([twin.run, twin.keep, twin.key, twin.pod, twin.memoryBytes, twin.cpuMillis]).toEqual([pool.run, pool.keep, null, "charts-skew", pool.memoryBytes, pool.cpuMillis]);
    expect(checks.filter((c) => c.needs.includes("charts-pool")).map((c) => [c.name, c.env.AFK_PGLITE_KEPT, c.pod])).toEqual([
      ["charts", "/cache/pglite-pool", "charts-skew"],
      ["clock-skew", "/cache/pglite-pool", "charts-skew"],
    ]);
    expect(checks.filter((c) => c.setup === false).map((c) => c.name)).toEqual(["diagrams", "kube-bins", "terraform", "terraform-providers"]);
    // terraform's providers come from a keyed need, made once on the checks pool's CPU while its lock files hold (AFK-5108).
    const providers = checks.find((c) => c.name === "terraform-providers")!;
    expect([providers.keep, providers.arch, providers.key]).toEqual([["/cache/terraform-plugins"], "amd64", ["deploy/terraform/providers.sh", "deploy/terraform/modules/**/.terraform.lock.hcl", "examples/aws/**/.terraform.lock.hcl"]]);
    const terraform = checks.find((c) => c.name === "terraform")!;
    expect([terraform.needs, terraform.env.TF_PLUGIN_CACHE_DIR, terraform.image]).toEqual([["terraform-providers"], "/cache/terraform-plugins", providers.image]);
    expect(terraform.run).toContain("-lockfile=readonly");
    // kube's API server and helm come the same way, keyed on their fetches and pins, on the checks pool's CPU (AFK-7448, AFK-8937).
    const bins = checks.find((c) => c.name === "kube-bins")!;
    expect([bins.keep, bins.arch, bins.key]).toEqual([["/cache/kube-api"], "amd64", ["scripts/kube-api.sh", "scripts/helm-bin.sh", "scripts/check-fetch.sh", "deploy/cluster-base/install.sh", "deploy/integration/chart/values.yaml"]]);
    const kube = checks.find((c) => c.name === "kube")!;
    expect([kube.needs, kube.paths]).toEqual([["kube-bins"], bins.paths]);
    expect(kube.paths).toContain("deploy/cell/chart");
    expect(kube.run).toContain('PATH="/cache/kube-api/bin:$PATH" AFK_KUBE_API=/cache/kube-api');
    // The chart tests' helm is fetched into the pod's own /cache on every run, since a pod's check takes no key (AFK-6789).
    const charts = checks.find((c) => c.name === "charts")!;
    expect([charts.key, charts.keep]).toEqual([null, []]);
    expect(charts.run).toContain('sh scripts/helm-bin.sh /cache/helm && PATH="/cache/helm/bin:$PATH" AFK_CHARTS_CHECK=1');
  });

  it("runs its quick checks in two pods, each in turn, and gives copies, which hands files back, a pod of its own (AFK-5293, AFK-11527)", async () => {
    const { readFileSync } = await import("node:fs");
    const checks = parseChecks(readFileSync(".afk/checks.yaml", "utf8")).checks;
    expect(checks.filter((c) => c.pod === "quick").map((c) => c.name)).toEqual(["guardrails", "types", "pool", "guards", "mac-types", "mac-suite", "reach"]);
    expect(checks.filter((c) => c.pod === "charts-skew").map((c) => c.name)).toEqual(["charts-pool", "charts", "clock-skew"]);
    const copies = checks.find((c) => c.name === "copies")!;
    expect([copies.pod, copies.needs]).toEqual([undefined, []]);
  });
});
