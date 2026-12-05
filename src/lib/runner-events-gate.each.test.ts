import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Each of the gate's own refusals, apart from whoIs (AFK-13190): here whoIs
 * takes every request for whoever `said.who` names, so a request the gate
 * sends on to Next shows the condition that sent it. runner-events-gate.test.ts
 * runs the same requests through proxy.ts with the real whoIs.
 */

const said = vi.hoisted(() => ({ who: { kind: "runner", sessionId: "s1" } as { kind: string; sessionId?: string }, crossSite: null as string | null }));

vi.mock("@/lib/hub", () => ({ onHub: () => true }));
vi.mock("./sign-in", async (actual) => ({
  ...(await actual<typeof import("./sign-in")>()),
  whoIs: async () => ({ ok: true, who: said.who }),
  crossSiteRefusal: () => said.crossSite,
}));

const { beforeNext } = await import("./runner-events-gate");

afterEach(() => {
  said.who = { kind: "runner", sessionId: "s1" };
  said.crossSite = null;
});

const machines = { "x-afk-door": "machines", authorization: "Bearer t" };
const taken = (path = "/api/runner/s1/events", headers: Record<string, string> = machines) => beforeNext("POST", path, headers);

describe("the gate's own refusals (AFK-13190)", () => {
  it("takes a runner's post on its own route", async () => {
    expect(await taken()).toBe("s1");
  });

  it("sends on an environment's driver token, whoever whoIs says it is", async () => {
    expect(await taken(undefined, { ...machines, authorization: "Bearer afkenv1.x.y" })).toBeNull();
  });

  it("sends on the door's people route", async () => {
    expect(await taken(undefined, { ...machines, "x-afk-door": " people " })).toBeNull();
  });

  it("sends on anyone whoIs takes for other than a runner", async () => {
    said.who = { kind: "research", sessionId: "s1" };
    expect(await taken()).toBeNull();
  });

  it("sends on a runner whoIs takes for another session", async () => {
    said.who = { kind: "runner", sessionId: "s2" };
    expect(await taken()).toBeNull();
  });

  it("sends on a post the cross-site check refuses", async () => {
    said.crossSite = "another site's page";
    expect(await taken()).toBeNull();
  });

  it("sends on an id outside a session id's characters, even one whoIs names", async () => {
    said.who = { kind: "runner", sessionId: "s%31" };
    expect(await taken("/api/runner/s%31/events")).toBeNull();
    said.who = { kind: "runner", sessionId: "s.1" };
    expect(await taken("/api/runner/s.1/events")).toBeNull();
  });
});
