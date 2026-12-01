import { describe, expect, it } from "vitest";
import { usageCounts } from "@/lib/store/bound/usage";
import { headedUserAgent } from "@/lib/screens";
import { POST } from "./route";

const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

const post = (route: string, userAgent: string | null, body: Record<string, unknown> = { kind: "view", viewport: "desktop" }) =>
  POST(
    new Request("http://x/api/usage", {
      method: "POST",
      headers: { "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
      body: JSON.stringify({ ...body, route }),
    }),
  );

const viewsOf = async (route: string) => (await usageCounts()).filter((c) => c.route === route).reduce((n, c) => n + c.count, 0);

/** The UI usage record keeps people's views and actions, and none of software's (AFK-2470). */
describe("POST /api/usage", () => {
  it("records a person's view and action", async () => {
    const route = `/p/[slug]/roadmap?t=${Math.random().toString(36).slice(2)}`;
    expect((await post(route, PERSON)).status).toBe(204);
    expect((await post(route, PERSON, { kind: "action", action: "button: Pace", viewport: "desktop" })).status).toBe(204);
    expect(await viewsOf(route)).toBe(2);
  });

  it("answers a session's browser, a headless one and a script as it would a person, and records none of them", async () => {
    const route = `/p/[slug]/roadmap?t=${Math.random().toString(36).slice(2)}`;
    // AFK-2458's kind: the board's session browser, sending a headed Chrome's agent with its mark.
    for (const ua of [headedUserAgent(155), "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36", "curl/8.7.1", null]) {
      expect((await post(route, ua)).status).toBe(204);
      expect((await post(route, ua, { kind: "action", action: "button: Pace", viewport: "desktop" })).status).toBe(204);
    }
    expect(await viewsOf(route)).toBe(0);
  });
});
