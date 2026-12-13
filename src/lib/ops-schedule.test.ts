import { describe, expect, it } from "vitest";
import { insideWindow, nextWindowOpening, parseWindow } from "./delivery/window";
import type { PromotionWindow } from "./ops-schedule-types";
import { parseDuration, parseOpsSchedule } from "./ops-schedule";

describe("parseOpsSchedule (AFK-440)", () => {
  it("reads every key from the policy's fenced block, and nothing outside it", () => {
    const parsed = parseOpsSchedule(`# Ops policy

soak: 99h is prose here, not the block

\`\`\`ops-schedule
soak: 24h   # a full day change
window: Mon-Fri 22:00-06:00 Europe/London
window: Sat,Sun 00:00-08:00 Europe/London
expiry_lead: 30d
rehearsal: 1w
stg_health: https://stg.example.com/health
prod_health: https://example.com/health
\`\`\`
`);
    expect(parsed!.errors).toEqual([]);
    expect(parsed!.schedule).toMatchObject({
      soakMs: 24 * 3_600_000,
      expiryLeadDays: 30,
      rehearsalMs: 7 * 86_400_000,
      stgHealth: "https://stg.example.com/health",
      prodHealth: "https://example.com/health",
    });
    expect(parsed!.schedule.windows.map((w) => w.days)).toEqual([
      [1, 2, 3, 4, 5],
      [0, 6],
    ]);
  });

  it("is null with no block, and names each line it cannot read", () => {
    expect(parseOpsSchedule("just prose")).toBeNull();
    const parsed = parseOpsSchedule("```ops-schedule\nsoak: a while\nwindow: Funday 10:00-11:00\nmood: calm\nprod_health: nope\n```");
    expect(parsed!.errors).toHaveLength(4);
    expect(parsed!.schedule.soakMs).toBeNull();
  });

  it("reads the production actions the policy names, brackets optional and repeatable (AFK-498)", () => {
    const parsed = parseOpsSchedule("```ops-schedule\nprod_actions: [promote, revert]\nprod_actions: restart, promote\n```");
    expect(parsed!.errors).toEqual([]);
    expect(parsed!.schedule.prodActions).toEqual(["promote", "revert", "restart"]);
    expect(parseOpsSchedule("```ops-schedule\nsoak: 1d\n```")!.schedule.prodActions).toEqual([]);
    expect(parseOpsSchedule("```ops-schedule\nprod_actions: []\n```")!.errors).toHaveLength(1);
  });

  it("reads the URLs probed for each target, repeatable, and refuses what isn't an http URL or carries a credential (AFK-1753)", () => {
    const parsed = parseOpsSchedule(
      "```ops-schedule\nprobe: stg https://stg.example.com/dashboard\nprobe: stg https://stg.example.com/health\nprobe: prd https://example.com/\nprobe: stg https://stg.example.com/dashboard\n```",
    );
    expect(parsed!.errors).toEqual([]);
    expect(parsed!.schedule.probes).toEqual([
      { target: "stg", url: "https://stg.example.com/dashboard" },
      { target: "stg", url: "https://stg.example.com/health" },
      { target: "prd", url: "https://example.com/" },
    ]);
    expect(parseOpsSchedule("```ops-schedule\nsoak: 1d\n```")!.schedule.probes).toEqual([]);
    const bad = parseOpsSchedule("```ops-schedule\nprobe: stg\nprobe: stg ftp://x.example.com/\nprobe: stg https://u:p@x.example.com/\nprobe: stg nope\n```");
    expect(bad!.errors).toHaveLength(4);
    expect(bad!.errors[2]).toContain("credential");
    expect(bad!.schedule.probes).toEqual([]);
  });

  it("reads a HEAD or GET with the status it should answer, a gRPC health check and a TCP connect, beside a bare GET (AFK-4639)", () => {
    const parsed = parseOpsSchedule(
      "```ops-schedule\nprobe: stg https://stg.example.com/\nprobe: stg HEAD https://stg.example.com/ 200\nprobe: stg get https://stg.example.com/ping 204\nprobe: prd grpcs://API.example.com:443/shop.Orders\nprobe: prd grpc://10.0.0.5:50051\nprobe: prd tcp://db.example.com:5432\nprobe: stg GET https://stg.example.com/\n```",
    );
    expect(parsed!.errors).toEqual([]);
    expect(parsed!.schedule.probes).toEqual([
      { target: "stg", url: "https://stg.example.com/" },
      { target: "stg", url: "HEAD https://stg.example.com/ 200", probe: { kind: "http", method: "HEAD", url: "https://stg.example.com/", expect: "200" } },
      { target: "stg", url: "GET https://stg.example.com/ping 204", probe: { kind: "http", method: "GET", url: "https://stg.example.com/ping", expect: "204" } },
      { target: "prd", url: "grpcs://api.example.com:443/shop.Orders", probe: { kind: "grpc", host: "api.example.com", port: 443, tls: true, service: "shop.Orders" } },
      { target: "prd", url: "grpc://10.0.0.5:50051", probe: { kind: "grpc", host: "10.0.0.5", port: 50051, tls: false, service: "" } },
      { target: "prd", url: "tcp://db.example.com:5432", probe: { kind: "tcp", host: "db.example.com", port: 5432 } },
    ]);
  });

  it("refuses a probe line in a form that writes, or that carries a credential, as the policy is read (AFK-4639)", () => {
    const refused = (value: string) => {
      const p = parseOpsSchedule("```ops-schedule\nprobe: " + value + "\n```")!;
      expect(p.schedule.probes).toEqual([]);
      expect(p.errors).toHaveLength(1);
      return p.errors[0];
    };
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(refused(`stg ${m} https://x.example.com/ 200`)).toContain("never writes");
    expect(refused("stg HEAD https://x.example.com/")).toContain("names no status");
    expect(refused("stg HEAD https://x.example.com/ 2xx")).toContain("not an HTTP status");
    expect(refused("stg HEAD https://u:p@x.example.com/ 200")).toContain("credential");
    expect(refused("stg https://x.example.com/?access_token=abc")).toContain("credential");
    expect(refused("stg HEAD https://x.example.com/?api_key=abc 200")).toContain("credential");
    expect(refused("stg grpcs://u:p@api.example.com:443")).toContain("credential");
    expect(refused("stg tcp://u@db.example.com:5432")).toContain("credential");
    expect(refused("stg grpc://api.example.com:50051?token=x")).toContain("query");
    expect(refused("stg tcp://db.example.com")).toContain("no host and port");
    expect(refused("stg tcp://db.example.com:5432/x")).toContain("path");
    expect(refused("stg grpc://api.example.com:443/a/b")).toContain("service name");
    expect(refused("stg HEAD tcp://db.example.com:5432 200")).toContain("only an http");
    expect(refused("stg ws://x.example.com/")).toContain("not an http");
    // A query that names nothing secret is kept, as today.
    expect(parseOpsSchedule("```ops-schedule\nprobe: stg https://x.example.com/?page=2\n```")!.errors).toEqual([]);
  });

  it("reads the places the product serves people from, and refuses one the block doesn't name (AFK-2876)", () => {
    const block = (lines: string) => parseOpsSchedule("```ops-schedule\n" + lines + "\n```")!;
    // A target is named by a deliver line, before or after it; a repeat is kept once.
    const targets = block("serves: prd-eu\ndeliver: stg by do\ndeliver: prd-eu by ops_manager, ask\nserves: prd-eu\nserves: board");
    expect(targets.errors).toEqual([]);
    expect(targets.schedule).toMatchObject({ serves: ["prd-eu", "board"], servesNone: false });
    // prd, where the block names prod_health and no targets.
    expect(block("prod_health: https://example.com/health\nserves: prd").schedule.serves).toEqual(["prd"]);
    // none, alone; and no line at all says nothing yet.
    expect(block("serves: none").schedule).toMatchObject({ serves: [], servesNone: true });
    expect(block("soak: 1d").schedule).toMatchObject({ serves: [], servesNone: false });

    const unnamed = block("deliver: stg by do\nserves: prd");
    expect(unnamed.schedule.serves).toEqual([]);
    expect(unnamed.errors).toEqual([expect.stringContaining("prod_health")]);
    // prd beside deliver lines for targets that serve nobody, such as a vendor's configuration (AFK-9224).
    const prdBesideTargets = block("prod_health: https://app.localhost/health\ndeliver: acme-config by ops_manager, ask-destructive\nserves: prd");
    expect(prdBesideTargets.errors).toEqual([]);
    expect(prdBesideTargets.schedule.serves).toEqual(["prd"]);
    const stranger = block("deliver: stg by do\nserves: elsewhere");
    expect(stranger.errors).toEqual(["serves: elsewhere is not a target any deliver line names, nor prd or board"]);
    expect(stranger.schedule.serves).toEqual([]);
    const both = block("deliver: stg by do\nserves: stg\nserves: none");
    expect(both.errors).toEqual([expect.stringContaining("serves: none")]);
    expect(both.schedule.serves).toEqual([]);
    expect(block("serves:").errors).toHaveLength(1);
    expect(block("serves: stg and prd").errors).toHaveLength(1);
  });

  it("reads how many times a place's soak soaks a crossed candidate again, 0 or 1, and once where the line doesn't say (AFK-12235)", () => {
    const parsed = (line: string) => parseOpsSchedule(`\`\`\`ops-schedule\nsoak: ${line}\n\`\`\``)!;
    expect(["stg 2h, rounds 3, again 0", "stg 2h, again 1", "stg 2h"].map((l) => parsed(l).schedule.soaks[0]?.again)).toEqual([0, 1, undefined]);
    expect(["stg 2h, again 2", "stg 2h, again", "stg 2h, again 0, again 1"].map((l) => parsed(l).errors)).toEqual([
      ['soak: stg\'s again "2" is neither 0 nor 1: `again 0` frees staging at the first crossing of its targets, and `again 1` soaks the candidate again once first'],
      ['soak: stg\'s again "" is neither 0 nor 1: `again 0` frees staging at the first crossing of its targets, and `again 1` soaks the candidate again once first'],
      ["soak: stg names again twice"],
    ]);
  });

  it("reads whether a place's soak builds a release of the candidate in its cell, once and alone (AFK-12618)", () => {
    const parsed = (line: string) => parseOpsSchedule(`\`\`\`ops-schedule\nsoak: ${line}\n\`\`\``)!;
    const on = parsed("stg-hub 2h, rounds 3, load 4, restarts 1 with restart-stg-hub, build");
    expect({ errors: on.errors, soak: on.schedule.soaks[0] }).toMatchObject({ errors: [], soak: { target: "stg-hub", rounds: 3, load: 4, restarts: { count: 1, tool: "restart-stg-hub" }, build: true } });
    expect(parsed("stg-hub 2h, rounds 3").schedule.soaks[0]?.build).toBeUndefined();
    expect(["stg 2h, build 1", "stg 2h, build, build"].map((l) => parsed(l).errors)).toEqual([
      ['soak: stg\'s "build 1" is `build` alone: the place builds a release of the candidate in its own cell, under the cell agent the candidate brought'],
      ["soak: stg names build twice"],
    ]);
  });

  it("reads whether a place's soak runs afk's own setup in its cell, once and alone, beside its build (AFK-14021)", () => {
    const parsed = (line: string) => parseOpsSchedule(`\`\`\`ops-schedule\nsoak: ${line}\n\`\`\``)!;
    const on = parsed("stg-hub 2h, rounds 3, load 4, restarts 1 with restart-stg-hub, build, setup, maintenance Sun 08:00 4h");
    expect({ errors: on.errors, soak: on.schedule.soaks[0] }).toMatchObject({ errors: [], soak: { target: "stg-hub", build: true, setup: true } });
    expect(parsed("stg-hub 2h, build").schedule.soaks[0]?.setup).toBeUndefined();
    expect(["stg 2h, setup now", "stg 2h, setup, setup"].map((l) => parsed(l).errors)).toEqual([
      ['soak: stg\'s "setup now" is `setup` alone: the place runs afk\'s own setup as a check pod in its own cell, under the cell agent the candidate brought'],
      ["soak: stg names setup twice"],
    ]);
    expect(parsed("stg 2h, settle").errors[0]).toContain("none of rounds, load, restarts, again, build, setup or maintenance");
  });

  it("reads a place's maintenance windows in UTC, which may repeat, and names the shape of one it can't read (AFK-12236)", () => {
    const parsed = (line: string) => parseOpsSchedule(`\`\`\`ops-schedule\nsoak: ${line}\n\`\`\``)!;
    expect(parsed("stg-hub 2h, again 1, maintenance Sun 08:00 4h, maintenance sun 12:00 4h").schedule.soaks[0]?.maintenance).toEqual([
      { day: 0, minute: 480, hours: 4, text: "Sun 08:00 4h" },
      { day: 0, minute: 720, hours: 4, text: "Sun 12:00 4h" },
    ]);
    expect(parsed("stg 2h, maintenance Fri 23:30 168h").schedule.soaks[0]?.maintenance).toEqual([{ day: 5, minute: 1410, hours: 168, text: "Fri 23:30 168h" }]);
    expect(parsed("stg 2h").schedule.soaks[0]?.maintenance).toBeUndefined();
    const shape = "`maintenance <Day> <HH:MM> <N>h`, in UTC, with Day one of Mon to Sun and N whole hours up to 168, e.g. `maintenance Sun 12:00 4h`";
    expect(["stg 2h, maintenance Sunday 12:00 4h", "stg 2h, maintenance Sun 24:00 4h", "stg 2h, maintenance Sun 12:00 30m", "stg 2h, maintenance Sun 12:00 169h", "stg 2h, maintenance Sun 12:00"].map((l) => parsed(l).errors)).toEqual([
      [`soak: stg's "maintenance Sunday 12:00 4h" is not a maintenance window: ${shape}`],
      [`soak: stg's "maintenance Sun 24:00 4h" is not a maintenance window: ${shape}`],
      [`soak: stg's "maintenance Sun 12:00 30m" is not a maintenance window: ${shape}`],
      [`soak: stg's "maintenance Sun 12:00 169h" is not a maintenance window: ${shape}`],
      [`soak: stg's "maintenance Sun 12:00" is not a maintenance window: ${shape}`],
    ]);
  });

  it("reads a place's own soak beside the default, keyed by its target, and names each part it cannot read (AFK-5515)", () => {
    const parsed = parseOpsSchedule(
      "```ops-schedule\nsoak: 12h\nsoak: stg-hub 2h, rounds 3, load 500, restarts 2 with restart-stg\nsoak: stg-cell 30m\n```",
    );
    expect(parsed!.errors).toEqual([]);
    expect(parsed!.schedule.soakMs).toBe(12 * 3_600_000);
    expect(parsed!.schedule.soaks).toEqual([
      { target: "stg-hub", floorMs: 2 * 3_600_000, rounds: 3, load: 500, restarts: { count: 2, tool: "restart-stg" }, text: "stg-hub 2h, rounds 3, load 500, restarts 2 with restart-stg" },
      { target: "stg-cell", floorMs: 30 * 60_000, rounds: null, load: null, restarts: null, text: "stg-cell 30m" },
    ]);
    // A place's soak alone leaves the default unset.
    expect(parseOpsSchedule("```ops-schedule\nsoak: stg 2h, rounds 1\n```")!.schedule.soakMs).toBeNull();
    const bad = (line: string) => parseOpsSchedule(`\`\`\`ops-schedule\nsoak: ${line}\n\`\`\``)!.errors;
    expect(bad("stg soon")).toEqual(['soak: stg\'s floor "soon" is not a duration (2h, 30m, 1d)']);
    expect(bad("stg 2h, rounds 0")).toEqual(['soak: stg\'s rounds "0" is not a whole number above 0']);
    expect(bad("stg 2h, rounds 2, rounds 3")).toEqual(["soak: stg names rounds twice"]);
    expect(bad("stg 2h, restarts 2")[0]).toMatch(/restarts name the declared tool afk restarts the place with/);
    expect(bad("stg 2h, users 40")[0]).toMatch(/"users 40" is none of rounds, load, restarts, again, build, setup or maintenance/);
    expect(parseOpsSchedule("```ops-schedule\nsoak: stg 2h\nsoak: stg 3h\n```")!.errors).toEqual(["soak: stg is named twice"]);
    // Two words read as a place's soak, so a floor that isn't a duration says so.
    expect(bad("a while")).toEqual(['soak: a\'s floor "while" is not a duration (2h, 30m, 1d)']);
    expect(bad("soon")).toEqual(['soak: "soon" is not a duration (24h, 30d, 1w)']);
  });

  it("reads durations in minutes, hours, days and weeks", () => {
    expect(parseDuration("90m")).toBe(90 * 60_000);
    expect(parseDuration("1.5h")).toBe(90 * 60_000);
    expect(parseDuration("2w")).toBe(14 * 86_400_000);
    expect(parseDuration("soon")).toBeNull();
  });
});

describe("insideWindow", () => {
  const w = (text: string) => parseWindow(text) as PromotionWindow;

  it("is open between its times on its days, in its own time zone", () => {
    const weekdays = w("Mon-Fri 09:00-17:00 Europe/London");
    // 2099-06-03 is a Wednesday; London is on BST, an hour ahead of UTC.
    expect(insideWindow(weekdays, new Date("2099-06-03T08:30:00Z"))).toBe(true);
    expect(insideWindow(weekdays, new Date("2099-06-03T07:30:00Z"))).toBe(false);
    expect(insideWindow(weekdays, new Date("2099-06-06T10:00:00Z"))).toBe(false);
  });

  it("runs past midnight, belonging to the day it opens on", () => {
    const fridayNight = w("Fri 22:00-06:00 UTC");
    expect(insideWindow(fridayNight, new Date("2099-06-05T23:00:00Z"))).toBe(true);
    expect(insideWindow(fridayNight, new Date("2099-06-06T05:59:00Z"))).toBe(true);
    expect(insideWindow(fridayNight, new Date("2099-06-06T22:30:00Z"))).toBe(false);
    expect(insideWindow(fridayNight, new Date("2099-06-04T23:00:00Z"))).toBe(false);
  });

  it("refuses a time zone it does not know", () => {
    expect(parseWindow("daily 01:00-02:00 Mars/Olympus")).toMatch(/time zone/);
  });
});

describe("nextWindowOpening (AFK-441)", () => {
  const schedule = (...lines: string[]) =>
    parseOpsSchedule(["```ops-schedule", ...lines.map((l) => `window: ${l}`), "```"].join("\n"))!.schedule;

  it("is the next opening, in the window's own time zone", () => {
    const s = schedule("Mon-Fri 22:00-06:00 Europe/London");
    // Wednesday 2099-06-03 at noon UTC: the window opens at 22:00 BST, 21:00 UTC.
    expect(nextWindowOpening(s, new Date("2099-06-03T12:00:00Z"))?.toISOString()).toBe("2099-06-03T21:00:00.000Z");
  });

  it("skips the window open now, and the days it does not run", () => {
    const s = schedule("Fri 22:00-06:00 UTC");
    // Friday 23:00 is inside it; the next opening is a week on.
    expect(nextWindowOpening(s, new Date("2099-06-05T23:00:00Z"))?.toISOString()).toBe("2099-06-12T22:00:00.000Z");
  });

  it("takes the earliest of several, and is null with none", () => {
    const s = schedule("Sat 08:00-09:00 UTC", "Thu 08:00-09:00 UTC");
    expect(nextWindowOpening(s, new Date("2099-06-03T12:00:00Z"))?.toISOString()).toBe("2099-06-04T08:00:00.000Z");
    expect(nextWindowOpening({ ...s, windows: [] }, new Date())).toBeNull();
  });
});
