import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// A route answering `text/event-stream` is held open, and every door in front of the board bounds it
// rather than cutting it at Envoy's default 15 s (AFK-7763): a session's transcript stream cut there
// went dark until the browser reconnected, and an answer made meanwhile stayed on the page for
// seconds. Five minutes, as the Security lead settled it: a dropped device stops counting as a viewer
// within that, and each reconnect meets the sign-in again.

const ROOT = path.join(__dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const DOOR = "deploy/hub/chart/templates/door.yaml";
const INTEGRATION = "deploy/integration/chart/templates/route.yaml";
const BOUND = "5m";
const DRIVER_HEADER = 'headers: [{ type: RegularExpression, name: authorization, value: "^Bearer afkenv1\\\\..+" }]';

/** Every route handler that answers an event stream, as its path with each `[param]` filled in. */
function streamPaths(): string[] {
  const api = path.join(ROOT, "src/app/api");
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.name === "route.ts" && readFileSync(at, "utf8").includes('"text/event-stream"')) {
        const route = "/api/" + path.relative(api, path.dirname(at)).split(path.sep).join("/");
        found.push(route.replace(/\[[^\]]+\]/g, "x-1"));
      }
    }
  };
  walk(api);
  return found;
}

type Rule = { text: string; paths: RegExp[]; request: string | null };

/** The rules of the HTTPRoute that begins at `from` in a template, raw: each one's path regexes and request timeout. */
function rulesOf(template: string, from: string): Rule[] {
  const start = template.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = template.indexOf("\n---", start);
  const route = template.slice(start, end < 0 ? undefined : end);
  return route
    .slice(route.indexOf("  rules:"))
    .split(/\n {4}- /)
    .slice(1)
    .map((text) => ({
      text,
      paths: [...text.matchAll(/type: RegularExpression, value: "(\/[^"]+)"/g)].map((m) => new RegExp(`^${m[1]}$`)),
      request: /timeouts: \{ request: (\w+) \}/.exec(text)?.[1] ?? null,
    }));
}

/** The match line of the rule that takes `p`, with any header left out. */
const matchOf = (rule: Rule) => /path: \{ type: RegularExpression, value: "[^"]+" \}/.exec(rule.text)?.[0];

describe("a held-open stream at each door before the board (AFK-7763)", () => {
  const paths = streamPaths();
  const door = read(DOOR);
  const doors: Record<string, Rule[]> = {
    "the hub's board route": rulesOf(door, "name: afk-hub-{{ $route }}"),
    "a staging hub's driver route": rulesOf(door, "name: afk-hub-board-driver"),
    "integration's board route": rulesOf(read(INTEGRATION), "name: afk-integration-board"),
  };

  it("finds the session's transcript stream among the routes that answer one", () => {
    expect(paths).toContain("/api/sessions/x-1/stream");
  });

  it.each(Object.keys(doors))("%s bounds every stream at 5 minutes, not Envoy's 15 s", (name) => {
    for (const p of paths) {
      const taking = doors[name].filter((r) => r.paths.some((re) => re.test(p)));
      expect(taking, `${name} has a rule of its own for ${p}`).toHaveLength(1);
      expect(taking[0].request, `${name}'s cut on ${p}`).toBe(BOUND);
      expect(taking[0].text, `${name}'s rule for ${p} takes GET`).toMatch(/method: GET/);
    }
  });

  it("repeats the board's match in the driver's route, with the driver's header, so a replay's stream never meets the sign-in", () => {
    for (const p of paths) {
      const board = doors["the hub's board route"].find((r) => r.paths.some((re) => re.test(p)))!;
      const driver = doors["a staging hub's driver route"].find((r) => r.paths.some((re) => re.test(p)))!;
      expect(matchOf(driver)).toBe(matchOf(board));
      expect(driver.text).toContain(DRIVER_HEADER);
      // The driver's catch-all carries the same header, so the stream's rule is the only one more specific.
      expect(doors["a staging hub's driver route"].at(-1)!.text).toContain(DRIVER_HEADER);
    }
  });

  it("is pinged well within the bound and Envoy's 5-minute idle timeout", () => {
    const ping = /setInterval\([\s\S]*?: ping[\s\S]*?\}, (\d+)\);/.exec(read("src/app/api/sessions/[id]/stream/route.ts"));
    expect(ping).not.toBeNull();
    expect(Number(ping![1])).toBeLessThan(60_000);
  });
});
