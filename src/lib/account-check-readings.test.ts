import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { log } from "./log";

/* AFK-2755: Check's one turn reports the account's usage, and Check records
   it against the account as a session's turn does. A draft, which no account
   holds yet, records nothing. */
const script = vi.hoisted(() => ({ messages: [] as unknown[], catalogueAsked: 0 }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => ({
    supportedModels: async () => {
      script.catalogueAsked += 1;
      return [];
    },
    close: () => {},
    async *[Symbol.asyncIterator]() {
      for (const m of script.messages) yield m;
    },
  }),
}));
vi.mock("./shell-env", () => ({ minimalLaunch: () => ({ env: {}, settings: {} }) }));

const { checkAccount, checkDraft, readUsage } = await import("./account-check");
const { createAccount, getAccount, markUsageLimit } = await import("./store/bound/accounts");
const { latestReading } = await import("./store/bound/limit-readings");

const FIVE_HOUR_RESET = 1_793_000_000;
const WEEK_RESET = 1_793_400_000;
const rateLimitEvent = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    unifiedWindows: {
      five_hour: { utilization: 0.31, resetsAt: FIVE_HOUR_RESET },
      seven_day: { utilization: 0.87, resetsAt: WEEK_RESET },
    },
  },
};

function tokenFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-check-"));
  const tokenPath = path.join(dir, "secret");
  writeFileSync(tokenPath, "sk-ant-oat01-test");
  return tokenPath;
}

describe("Check's readings", () => {
  it("records both windows its turn reports against the account", async () => {
    const account = await createAccount(`Checked ${Math.random().toString(36).slice(2)}`, tokenFile(), { provider: "subscription" });
    script.messages = [{ type: "system", subtype: "init" }, rateLimitEvent, { type: "result", is_error: false }];
    expect(await checkAccount(account)).toMatchObject({ signedIn: true });
    expect(await latestReading("five_hour", account.id)).toMatchObject({
      accountId: account.id,
      resetsAt: new Date(FIVE_HOUR_RESET * 1000).toISOString(),
      utilization: 0.31,
    });
    expect(await latestReading("seven_day", account.id)).toMatchObject({
      accountId: account.id,
      resetsAt: new Date(WEEK_RESET * 1000).toISOString(),
      utilization: 0.87,
    });
  });

  it("records nothing for a draft, and still answers", async () => {
    script.messages = [{ type: "system", subtype: "init" }, rateLimitEvent, { type: "result", is_error: false }];
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    try {
      const report = await checkDraft({
        name: "Draft",
        provider: "subscription",
        secret: { token: "sk-ant-oat01-test" },
        providerSettings: {},
        modelMap: {},
      });
      expect(report).toMatchObject({ signedIn: true });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("reads usage with one turn and no catalogue, recorded against the account (AFK-2755)", async () => {
    const account = await createAccount(`Read ${Math.random().toString(36).slice(2)}`, tokenFile(), { provider: "subscription" });
    script.messages = [{ type: "system", subtype: "init" }, rateLimitEvent, { type: "result", is_error: false }];
    script.catalogueAsked = 0;
    expect(await readUsage(account)).toEqual({ refused: false, readings: 2 });
    expect(script.catalogueAsked).toBe(0);
    expect(await latestReading("seven_day", account.id)).toMatchObject({ accountId: account.id, utilization: 0.87 });
  });

  it("says when the usage turn's credential is refused", async () => {
    const account = await createAccount(`Refused ${Math.random().toString(36).slice(2)}`, tokenFile(), { provider: "subscription" });
    script.messages = [{ type: "system", subtype: "init" }, { type: "assistant", error: "authentication_failed" }];
    expect(await readUsage(account)).toEqual({ refused: true, readings: 0 });
  });
  /* AFK-6299: the usage turn's own reading lifts a stamp Anthropic's early reset outdated, and nothing else does. */
  describe("on an account stamped out of usage days ahead", () => {
    async function stamped() {
      const account = await createAccount(`Stamped ${Math.random().toString(36).slice(2)}`, tokenFile(), { provider: "subscription" });
      const until = new Date(Date.now() + 2 * 86_400_000).toISOString();
      await markUsageLimit(account.id, until);
      return { account: (await getAccount(account.id))!, until };
    }
    const reading = (week: number) => ({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.01, resetsAt: FIVE_HOUR_RESET }, seven_day: { utilization: week, resetsAt: WEEK_RESET } } },
    });

    it("lifts the stamp where the turn ran and read every window under 100%", async () => {
      const { account } = await stamped();
      script.messages = [{ type: "system", subtype: "init" }, reading(0.02), { type: "result", is_error: false }];
      await readUsage(account);
      expect((await getAccount(account.id))!.usageLimit).toBeNull();
    });

    it("leaves it where a window read 100%, the turn failed, or the credential was refused", async () => {
      for (const messages of [
        [{ type: "system", subtype: "init" }, reading(1), { type: "result", is_error: false }],
        [{ type: "system", subtype: "init" }, reading(0.02), { type: "assistant", error: "rate_limit" }, { type: "result", is_error: true }],
        [{ type: "system", subtype: "init" }, reading(0.02), { type: "assistant", error: "authentication_failed" }],
      ]) {
        const { account, until } = await stamped();
        script.messages = messages;
        await readUsage(account);
        expect(Date.parse((await getAccount(account.id))!.usageLimit!.until)).toBe(Date.parse(until));
      }
    });
  });
});
