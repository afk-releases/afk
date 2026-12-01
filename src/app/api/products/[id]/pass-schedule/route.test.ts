import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoleWakeResult } from "@/lib/domain/sessions";

let wake: RoleWakeResult;
const opts: unknown[] = [];
vi.mock("@/lib/store/bound/docs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store/bound/docs")>()),
  policyDocsFor: async () => [],
}));
vi.mock("@/lib/store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/store/bound/products")>()),
  getProduct: async () => ({ id: "p" }),
}));
let wait: { ref: string | null; items: string[] } | null = null;
vi.mock("@/lib/role-waits", () => ({ roleWait: async () => wait }));
vi.mock("@/lib/role-wakes", () => ({
  roleWakes: {
    wakeRole: async (_owner: unknown, _job: unknown, o: unknown) => {
      opts.push(o);
      return wake;
    },
  },
}));

const { POST } = await import("./route");
const { FIRST_STANDARD_PASS_TASK } = await import("@/lib/wakes");

const press = (pass = "ux") =>
  POST(new Request("http://x/api/products/p/pass-schedule", { method: "POST", body: JSON.stringify({ pass }) }), {
    params: Promise.resolve({ id: "p" }),
  });

/** Run now names the reason its wake was refused, each in its own words (AFK-1599). */
describe("POST /api/products/[id]/pass-schedule", () => {
  beforeEach(() => {
    wake = { ok: true, sessionId: "s" };
    wait = null;
  });

  it("answers the session it started", async () => {
    const res = await press();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionId: "s" });
  });

  it("is a person's press: never waits for the cell's pause or for money (AFK-1948)", async () => {
    opts.length = 0;
    await press();
    expect(opts[0]).toMatchObject({ attended: true });
    expect(opts[0]).not.toHaveProperty("scheduled");
    expect(opts[0]).not.toHaveProperty("waitsForMoney");
  });

  it("drafts a Verification standard first at a codebase pass on a product with none (AFK-3330)", async () => {
    opts.length = 0;
    await press("architecture");
    expect(opts[0]).toMatchObject({ task: FIRST_STANDARD_PASS_TASK.attended });
  });

  it("says the role is already running", async () => {
    wake = { ok: false, reason: "already-live" };
    const res = await press();
    expect([res.status, (await res.json()).error]).toEqual([409, "UX manager is already running for this product"]);
  });

  it("names the Inbox items the live session waits on, to answer before pressing again (AFK-9082)", async () => {
    wake = { ok: false, reason: "already-live" };
    wait = { ref: "AFK-12", items: ["“Security standard, first draft” (AFK-13)", "the Question “SIEM export”"] };
    const res = await press("security");
    expect([res.status, (await res.json()).error]).toEqual([
      409,
      "Security lead is already running for this product as AFK-12, waiting on you: answer “Security standard, first draft” (AFK-13) and the Question “SIEM export” in your Inbox, then press Run now again",
    ]);
  });

  it("keeps the plain words where the live session waits on nothing in the Inbox", async () => {
    wake = { ok: false, reason: "already-live" };
    wait = { ref: "AFK-12", items: [] };
    const res = await press();
    expect((await res.json()).error).toBe("UX manager is already running for this product");
  });

  it("says afk has just restarted, not that the role is running (AFK-2030)", async () => {
    wake = { ok: false, reason: "adopting" };
    const res = await press();
    expect([res.status, (await res.json()).error]).toEqual([
      409,
      "UX manager can't start yet: afk has just restarted and is still reconnecting to its running sessions — try again in a minute",
    ]);
  });

  it("says the role is not switched on", async () => {
    wake = { ok: false, reason: "role-off" };
    const res = await press();
    expect([res.status, (await res.json()).error]).toEqual([409, "UX manager is not switched on for this product"]);
  });

  it("says the cell is paused or the kill switch is engaged, not that the role is off", async () => {
    wake = { ok: false, reason: "paused" };
    const res = await press();
    const { error } = await res.json();
    expect(res.status).toBe(409);
    expect(error).toMatch(/paused or the kill switch is engaged — try again once it's resumed/);
    expect(error).not.toMatch(/not switched on/);
  });

  it("says the pool is held, in the spawn's own words, rather than opening a session that errors (AFK-3440)", async () => {
    const why = "every Claude account in its pool is held until 2026-10-30T16:00:00.000Z: this account's weekly limit is reached";
    wake = { ok: false, reason: "held", why, backAt: "2026-10-30T16:00:00.000Z" };
    const res = await press();
    expect([res.status, (await res.json()).error]).toEqual([409, `UX manager can't start: ${why}`]);
  });

  it("names the skill as a platform fault", async () => {
    wake = { ok: false, reason: "skill-off", skills: ["afk:design"] };
    const res = await press();
    const { error } = await res.json();
    expect(res.status).toBe(500);
    expect(error).toMatch(/platform fault/);
    expect(error).toMatch(/afk:design/);
  });
});
