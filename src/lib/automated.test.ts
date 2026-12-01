import { describe, expect, it } from "vitest";
import { isAutomated, SESSION_AGENT_MARK } from "./automated";
import { headedUserAgent } from "./screens";

/** What a person's browsers send: Chrome, Safari on a Mac and on an iPhone, Firefox. */
const PEOPLE = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 15.0; rv:140.0) Gecko/20100101 Firefox/140.0",
];

describe("whether a request is software's (AFK-2470)", () => {
  it("counts a person's browser as a person's", () => {
    for (const ua of PEOPLE) expect(isAutomated(ua), ua).toBe(false);
  });

  it("tells curl, Python's urllib, Node's fetch, the HTTP libraries and a headless Chromium apart", () => {
    for (const ua of [
      "curl/8.7.1",
      "Python-urllib/3.12",
      "python-requests/2.32.3",
      "node",
      "undici",
      "axios/1.7.7",
      "Go-http-client/1.1",
      "Wget/1.24.5",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.7390.37 Safari/537.36",
    ])
      expect(isAutomated(ua), ua).toBe(true);
  });

  it("tells a session's own browser apart by its mark, though it sends a headed Chrome's agent", () => {
    // AFK-2458's kind: the board's own session browser, which `screens.ts` gives a headed agent.
    const session = headedUserAgent(155);
    expect(session.endsWith(` ${SESSION_AGENT_MARK}`)).toBe(true);
    expect(session.startsWith(PEOPLE[0])).toBe(true);
    expect(isAutomated(session)).toBe(true);
    // The mark is a token, not a substring of somebody's agent.
    expect(isAutomated(`${PEOPLE[0]} not-afk-sessions`)).toBe(false);
  });

  it("knows afk's own agents, and a request with no agent at all", () => {
    expect(isAutomated("afk-probe")).toBe(true);
    expect(isAutomated("afk")).toBe(true);
    expect(isAutomated(undefined)).toBe(true);
    expect(isAutomated("")).toBe(true);
    expect(isAutomated(null)).toBe(true);
  });
});
