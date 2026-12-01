import { describe, expect, it } from "vitest";
import { KiroRefused, KiroUnanswered, effortsOf, kiroManagementUrl, kiroUsageOf, readKiroListed, readKiroSeat, readKiroUsage } from "./kiro-management";
import { KIRO_STANDIN_KEY, KIRO_STANDIN_POOLED_KEY, KIRO_STANDIN_UNCAPPED_KEY } from "./kiro-stub";

/* AFK-6738: Check's three calls to Kiro's management API, through the suite's stand-in. */

describe("Kiro's management API", () => {
  it("names only the profile Region's host", () => {
    expect(kiroManagementUrl("eu-central-1")).toBe("https://management.eu-central-1.kiro.dev/");
  });

  it("reads a seat's Claude models with their effort levels, and counts the rest it lists", async () => {
    const seat = await readKiroSeat(KIRO_STANDIN_KEY, "eu-central-1");
    expect(seat.listed).toBe(6);
    expect(seat.claude.map((m) => m.id)).toEqual(["claude-opus-5.5", "claude-sonnet-5.5", "claude-haiku-5.5", "claude-sonnet-4.5"]);
    expect(seat.claude[0].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(seat.claude[3].efforts).toEqual([]);
    // What a Kiro account may run adds Auto, in Kiro's order (AFK-9120); never its GPT model.
    expect(seat.runs.map((m) => m.id)).toEqual(["auto", "claude-opus-5.5", "claude-sonnet-5.5", "claude-haiku-5.5", "claude-sonnet-4.5"]);
  });

  it("lists every model the seat lists by its name, Auto and GPT included, for a pinned todo's Model menu (AFK-8575)", async () => {
    expect(await readKiroListed(KIRO_STANDIN_KEY, "eu-central-1")).toEqual([
      { id: "auto", name: "Auto" },
      { id: "claude-opus-5.5", name: "Claude Opus 5.5" },
      { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5.5", name: "Claude Haiku 5.5" },
      { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
      { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    ]);
  });

  it("reads a model's effort levels where kiro-cli 3.x's engine does, in its schema's output_config, else its reasoning", () => {
    const schema = (path: string, levels: unknown[]) => ({ type: "object", properties: { [path]: { type: "object", properties: { effort: { type: "string", enum: levels, default: "high" } } } } });
    expect(effortsOf({ modelId: "claude-opus-5.5", additionalModelRequestFieldsSchema: schema("output_config", ["low", "high", "max"]) })).toEqual(["low", "high", "max"]);
    expect(effortsOf({ modelId: "gpt-5.6-terra", additionalModelRequestFieldsSchema: schema("reasoning", ["none", "medium"]) })).toEqual(["none", "medium"]);
    // A field named like effort outside the schema is not where Kiro lists levels.
    expect(effortsOf({ modelId: "claude-sonnet-4.5", supportedEffortLevels: ["low", "high"] })).toEqual([]);
    expect(effortsOf({ modelId: "claude-sonnet-4.5", additionalModelRequestFieldsSchema: schema("output_config", []) })).toEqual([]);
    expect(effortsOf({ modelId: "claude-sonnet-4.5", additionalModelRequestFieldsSchema: "{}" })).toEqual([]);
  });

  it("reads every page of models Kiro gives, past the five it once stopped at, and ends at a token it gave already (AFK-8997)", async () => {
    const paged = (repeat: boolean): typeof fetch => async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { nextToken?: string };
      const page = body.nextToken ? Number(body.nextToken.slice(1)) : 0;
      const nextToken = page < 7 ? `p${page + 1}` : repeat ? "p7" : undefined;
      return new Response(JSON.stringify({ models: [{ modelId: `model-${page}`, modelName: `Model ${page}` }], ...(nextToken ? { nextToken } : {}) }), { status: 200 });
    };
    const was = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect((await readKiroListed("ksk_x", "eu-central-1", paged(false))).map((m) => m.id)).toEqual(Array.from({ length: 8 }, (_, i) => `model-${i}`));
      // A Kiro handing back the same token again ends the read rather than looping.
      expect(await readKiroListed("ksk_x", "eu-central-1", paged(true))).toHaveLength(8);
    } finally {
      process.env.VITEST = was;
    }
  });

  it("throws KiroRefused for a key Kiro refuses", async () => {
    await expect(readKiroSeat("ksk_somebody_elses_key", "eu-central-1")).rejects.toBeInstanceOf(KiroRefused);
  });

  it("says it couldn't read an answer with no models, never that the seat serves none", async () => {
    const realFetch: typeof fetch = async (_url, init) => {
      const target = new Headers(init?.headers).get("x-amz-target");
      return new Response(JSON.stringify(target?.endsWith("ListAvailableModels") ? { modelSummaries: [] } : {}), { status: 200 });
    };
    // Off the stand-in, as on a hub.
    const was = process.env.VITEST;
    delete process.env.VITEST;
    try {
      await expect(readKiroSeat("ksk_x", "eu-central-1", realFetch)).rejects.toThrow(new KiroUnanswered("Kiro answered, but afk couldn't read its list of models"));
    } finally {
      process.env.VITEST = was;
    }
  });
});

/* AFK-6742: a seat's month of credits, read from GetUsageLimits. */
describe("a seat's credits", () => {
  it("reads the stand-in's credits and the month's reset", async () => {
    const { setKiroStandinUsage } = await import("./kiro-stub");
    setKiroStandinUsage({ used: 120, limit: 1000, resetsAt: "2026-12-01T00:00:00.000Z" });
    try {
      expect(await readKiroUsage(KIRO_STANDIN_KEY, "eu-central-1")).toMatchObject({ used: 120, limit: 1000, resetsAt: "2026-12-01T00:00:00.000Z" });
      expect((await readKiroSeat(KIRO_STANDIN_KEY, "eu-central-1")).usage).toMatchObject({ used: 120, limit: 1000, resetsAt: "2026-12-01T00:00:00.000Z" });
    } finally {
      setKiroStandinUsage(null);
    }
    await expect(readKiroUsage("ksk_not_a_seat", "eu-central-1")).rejects.toBeInstanceOf(KiroRefused);
  });

  it("reads the credit breakdown as kiro-cli's engine does, never the older per-feature limits", () => {
    expect(
      kiroUsageOf({
        usageBreakdownList: [{ resourceType: "CREDIT", currentUsageWithPrecision: 12.5, usageLimitWithPrecision: 50, nextDateReset: 1_796_083_200 }],
      }),
    ).toEqual({ used: 12.5, limit: 50, resetsAt: "2026-12-01T00:00:00.000Z" });
    // Both lists, as Kiro answers them: the CREDIT breakdown, with the answer's own reset.
    expect(
      kiroUsageOf({
        limits: [{ type: "AGENTIC_REQUEST", currentUsage: 0, totalUsageLimit: 0 }],
        usageBreakdownList: [
          { resourceType: "AGENTIC_REQUEST", currentUsage: 1, usageLimit: 5 },
          { resourceType: "CREDIT", unit: "CREDIT", currentUsage: 3, usageLimit: 10 },
        ],
        nextDateReset: "2026-12-01T00:00:00Z",
      }),
    ).toEqual({ used: 3, limit: 10, resetsAt: "2026-12-01T00:00:00.000Z" });
    // No breakdown, no allowance, or no reset: nothing afk can read, never a seat at 0%.
    expect(kiroUsageOf({ limits: [{ type: "CREDIT", currentUsage: 3, totalUsageLimit: 10 }], nextDateReset: 1_796_083_200 })).toBeNull();
    expect(kiroUsageOf({ usageBreakdownList: [] })).toBeNull();
    expect(kiroUsageOf({ usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 3, usageLimit: 0, nextDateReset: 1_796_083_200 }] })).toBeNull();
    expect(kiroUsageOf({ usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 3, usageLimit: 10 }] })).toBeNull();
  });

  it("reads a seat with no cap as kiro-cli's engine does: credits used, with no allowance (AFK-7193)", () => {
    // Dev Squad's seat, with overage on, as GetUsageLimits answered it on 13 Nov 2026.
    expect(
      kiroUsageOf({
        usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 32, currentUsageWithPrecision: 32.28, usageLimit: 999999, usageLimitWithPrecision: 999999 }],
        nextDateReset: 1_796_083_200,
      }),
    ).toEqual({ used: 32.28, limit: null, resetsAt: "2026-12-01T00:00:00.000Z" });
    expect(kiroUsageOf({ usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 3, usageLimit: 1_000_000, nextDateReset: 1_796_083_200 }] })?.limit).toBeNull();
    // Just under the figure is a cap, however large.
    expect(kiroUsageOf({ usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 3, usageLimit: 999_998, nextDateReset: 1_796_083_200 }] })?.limit).toBe(999_998);
  });

  it("asks as kiro-cli's engine, so Kiro serves the whole catalogue and the credits", async () => {
    const sent: { target: string | null; body: unknown }[] = [];
    const realFetch: typeof fetch = async (url, init) => {
      sent.push({ target: new Headers(init?.headers).get("x-amz-target"), body: JSON.parse(String(init?.body)) });
      const { kiroStubFetch } = await import("./kiro-stub");
      return kiroStubFetch(url, init);
    };
    const was = process.env.VITEST;
    delete process.env.VITEST;
    try {
      const seat = await readKiroSeat(KIRO_STANDIN_KEY, "eu-central-1", realFetch);
      expect(seat.claude.map((m) => m.id)).toContain("claude-opus-5.5");
      expect(seat.usage).toMatchObject({ used: 22, limit: 500 });
    } finally {
      process.env.VITEST = was;
    }
    expect(sent.slice(1)).toEqual([
      { target: "KiroControlPlaneBearerService.ListAvailableModels", body: { origin: "KIRO_CLI" } },
      { target: "KiroControlPlaneBearerService.GetUsageLimits", body: { origin: "KIRO_CLI" } },
    ]);
  });
});

/* AFK-10905: what a GetUsageLimits answer says of the seat beside its credits, read as kiro-cli 3.2.1's engine's schema names it. */
describe("what a seat's usage answer says of it", () => {
  const credit = { resourceType: "CREDIT", currentUsageWithPrecision: 687.5, currentUsage: 687, usageLimitWithPrecision: 1000, usageLimit: 1000, nextDateReset: 1_796_083_200 };
  const holder = { userId: "user-0001", email: "holder@acme.test" };

  it("keeps every field the plan's facts list but userInfo, under Kiro's own names", () => {
    const usage = kiroUsageOf({
      subscriptionInfo: { type: "KIRO_PRO_MAX", subscriptionTitle: "Kiro Pro Max", overageCapability: "OVERAGE_CAPABLE", upgradeCapability: "UPGRADE_CAPABLE", subscriptionManagementTarget: "https://app.kiro.dev" },
      overageConfiguration: { overageStatus: "ENABLED" },
      userInfo: holder,
      usageBreakdownList: [
        {
          ...credit,
          currentOverages: 175,
          currentOveragesWithPrecision: 175.25,
          overageRate: 0.04,
          overageCharges: 7.01,
          overageCap: 500,
          overageCapWithPrecision: 500,
          currency: "USD",
          dimensionType: "NON_POOLED",
          freeTrialInfo: { freeTrialStatus: "ACTIVE", freeTrialExpiry: 1_827_187_200, currentUsage: 0, currentUsageWithPrecision: 0, usageLimit: 500, usageLimitWithPrecision: 500 },
          bonuses: [
            { bonusCode: "B1", displayName: "Launch bonus", status: "ACTIVE", expiresAt: 1_798_934_400, currentUsage: 10, usageLimit: 40 },
            { displayName: "Spent bonus", status: "EXHAUSTED", currentUsage: 20, usageLimit: 20 },
          ],
          overageCredits: [{ currentUsage: 25, usageLimit: 125, expiresAt: 1_798_934_400 }, { usageLimit: 100 }],
        },
      ],
    });
    expect(usage).toEqual({
      used: 687.5,
      limit: 1000,
      resetsAt: "2026-12-01T00:00:00.000Z",
      seat: {
        subscription: { type: "KIRO_PRO_MAX", subscriptionTitle: "Kiro Pro Max", overageCapability: "OVERAGE_CAPABLE", upgradeCapability: "UPGRADE_CAPABLE" },
        overageStatus: "ENABLED",
        currentOverages: 175,
        currentOveragesWithPrecision: 175.25,
        overageRate: 0.04,
        overageCharges: 7.01,
        overageCap: 500,
        overageCapWithPrecision: 500,
        currency: "USD",
        dimensionType: "NON_POOLED",
        freeTrial: { status: "ACTIVE", expiresAt: "2027-11-26T00:00:00.000Z", currentUsage: 0, currentUsageWithPrecision: 0, usageLimit: 500, usageLimitWithPrecision: 500 },
        bonuses: [
          { name: "Launch bonus", status: "ACTIVE", expiresAt: "2027-01-03T00:00:00.000Z", currentUsage: 10, usageLimit: 40 },
          { name: "Spent bonus", status: "EXHAUSTED", currentUsage: 20, usageLimit: 20 },
        ],
        addOns: [{ currentUsage: 25, usageLimit: 125, expiresAt: "2027-01-03T00:00:00.000Z" }, { usageLimit: 100 }],
      },
    });
    // userInfo names the person, and nothing of it is read.
    expect(JSON.stringify(usage)).not.toMatch(/user-0001|holder@acme\.test|userInfo/);
  });

  it("reads each field Kiro leaves out as absent, never as zero or a plan", () => {
    expect(kiroUsageOf({ usageBreakdownList: [credit] })).toEqual({ used: 687.5, limit: 1000, resetsAt: "2026-12-01T00:00:00.000Z" });
    // Empty or unreadable pieces are absent too, and userInfo alone is no seat fact.
    const sparse = kiroUsageOf({
      subscriptionInfo: { type: "", subscriptionTitle: null },
      overageConfiguration: {},
      userInfo: holder,
      usageBreakdownList: [{ ...credit, currentOverages: "n/a", freeTrialInfo: {}, bonuses: [null, {}], overageCredits: "none" }],
    });
    expect(sparse).toEqual({ used: 687.5, limit: 1000, resetsAt: "2026-12-01T00:00:00.000Z" });
    // A seat that names its pooling alone keeps only that.
    expect(kiroUsageOf({ usageBreakdownList: [{ ...credit, dimensionType: "POOLED" }] })?.seat).toEqual({ dimensionType: "POOLED" });
  });

  it("answers the stand-in's three scripted seats: a Pro seat with trial credits and add-on packs, a pooled seat, and one with overage on", async () => {
    const pro = await readKiroUsage(KIRO_STANDIN_KEY, "eu-central-1");
    expect(pro).toMatchObject({ used: 22, limit: 500, seat: { subscription: { type: "KIRO_PRO" }, overageStatus: "DISABLED", dimensionType: "NON_POOLED", freeTrial: { status: "ACTIVE", usageLimit: 500 } } });
    expect(pro.seat?.addOns?.map((p) => p.usageLimit)).toEqual([125, 125]);
    const pooled = await readKiroUsage(KIRO_STANDIN_POOLED_KEY, "eu-central-1");
    expect(pooled).toMatchObject({ used: 140, limit: 500, seat: { dimensionType: "POOLED" } });
    expect(pooled.seat).not.toHaveProperty("overageStatus");
    const open = await readKiroUsage(KIRO_STANDIN_UNCAPPED_KEY, "eu-central-1");
    expect(open).toMatchObject({ used: 32.28, limit: null, seat: { overageStatus: "ENABLED", overageRate: 0.04 } });
    for (const u of [pro, pooled, open]) expect(JSON.stringify(u)).not.toMatch(/seat-holder/);
  });
});
