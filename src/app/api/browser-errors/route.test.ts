import { describe, expect, it } from "vitest";
import { browserErrorGroups } from "@/lib/store/bound/browser-errors";
import { POST } from "./route";

const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
const HEADLESS = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36";
// A fake GitHub token, joined so no scanner takes it for one.
const SECRET = ["ghp_", "a".repeat(32), "9z9z"].join("");

const build = () => `t-${Math.random().toString(36).slice(2, 10)}`;

const report = (over: Record<string, unknown> = {}) => ({
  kind: "window",
  name: "TypeError",
  message: "x is undefined",
  stack: "TypeError: x is undefined\n    at Pane (https://b.example/_next/c.js:1:2)",
  route: "/todos/[ref]",
  build: "b1",
  serverBuild: "b1",
  viewport: "desktop",
  hidden: false,
  ...over,
});

const post = (body: unknown, userAgent: string | null = PERSON, raw?: string) =>
  POST(
    new Request("http://x/api/browser-errors", {
      method: "POST",
      headers: { "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
      body: raw ?? JSON.stringify(body),
    }),
  );

/** POST /api/browser-errors: what a report may carry, and what is kept of it (AFK-2872). */
describe("POST /api/browser-errors", () => {
  it("keeps a person's report, unmarked, and a headless browser's, marked automated", async () => {
    const b = build();
    expect((await post(report({ build: b }))).status).toBe(204);
    expect((await post(report({ build: b }), HEADLESS)).status).toBe(204);
    const groups = await browserErrorGroups({ build: b });
    expect(groups.map((g) => g.automated).sort()).toEqual([false, true]);
  });

  it("redacts a secret in the message and the stack before storing either", async () => {
    const b = build();
    const res = await post(report({ build: b, message: `bad token ${SECRET}`, stack: `Error: bad token ${SECRET}\n    at f (x.js:1:2)` }), HEADLESS);
    expect(res.status).toBe(204);
    const [g] = await browserErrorGroups({ build: b });
    expect(g.sampleMessage).toContain("[redacted: GitHub token");
    expect(g.sampleMessage).not.toContain(SECRET);
    expect(g.sampleStack).not.toContain(SECRET);
    expect(g.automated).toBe(true);
  });

  it("refuses a body past 16 KB with 413, before parsing it", async () => {
    expect((await post(null, PERSON, `{"pad":"${"x".repeat(16 * 1024)}"}`)).status).toBe(413);
    // Not JSON at all, and still over the cap: the cap is read first.
    expect((await post(null, PERSON, "x".repeat(16 * 1024 + 1))).status).toBe(413);
  });

  it("cuts the message at 1,000 characters and the stack at 8,000", async () => {
    const b = build();
    expect((await post(report({ build: b, message: "m".repeat(1500), stack: "s".repeat(9000) }))).status).toBe(204);
    const [g] = await browserErrorGroups({ build: b });
    expect(g.sampleMessage).toHaveLength(1000);
    expect(g.sampleStack).toHaveLength(8000);
  });

  it("refuses a field it can't read", async () => {
    for (const bad of [
      { kind: "console" },
      { message: 4 },
      { stack: {} },
      { route: "todos" },
      { route: `/${"r".repeat(300)}` },
      { build: "not a token!" },
      { build: "b".repeat(65) },
      { serverBuild: "two words" },
      { digest: "a digest" },
      { viewport: "tablet" },
      { hidden: "no" },
    ]) {
      expect((await post(report(bad))).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await post(null, PERSON, "not json")).status).toBe(400);
    expect((await post(null, PERSON, "[1]")).status).toBe(400);
  });

  it("stores the route as a pattern and nothing of the person", async () => {
    const b = build();
    const id = crypto.randomUUID();
    expect((await post(report({ build: b, route: `/sessions/${id}?doc=${id}&tab=todos`, digest: "1234567" }))).status).toBe(204);
    const [g] = await browserErrorGroups({ build: b });
    expect(g.route).toBe("/sessions/[id]?doc=*&tab=todos");
    expect(g.sampleDigest).toBe("1234567");
    // No column holds the agent, an address or a person: the row is the error alone.
    expect(JSON.stringify(g)).not.toContain(id);
    expect(JSON.stringify(g)).not.toContain("Mozilla");
    expect(Object.keys(g).sort()).toEqual(
      [
        "automated", "behindCount", "build", "count", "fingerprint", "firstSeen", "hiddenCount", "kind", "lastSeen",
        "name", "route", "sampleDigest", "sampleMessage", "sampleServerBuild", "sampleStack", "sampleViewport",
      ].sort(),
    );
  });
});
