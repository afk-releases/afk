import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KIRO_STANDIN_KEY } from "./kiro-stub";

/*
 * AFK-8555: where a Kiro account leads All clients' pool, the pickers'
 * catalogue is read from the seat, never from a Claude Code launch, which a
 * Kiro seat can't give; and a seat that can't be read keeps the CLI's memo,
 * retry and give-up. `asked` counts every Claude Code query, and `reads`
 * every ListAvailableModels, which `fail` makes throw.
 */
const seen = vi.hoisted(() => ({ asked: 0, reads: 0, fail: false, none: false }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    seen.asked += 1;
    return { supportedModels: async () => [], close: () => {} };
  },
}));
vi.mock("./kiro-management", async (importOriginal) => {
  const real = await importOriginal<typeof import("./kiro-management")>();
  return {
    ...real,
    readKiroModels: async (...args: Parameters<typeof real.readKiroModels>) => {
      seen.reads += 1;
      if (seen.fail) throw new real.KiroUnanswered("Kiro didn't answer");
      if (seen.none) return [];
      return await real.readKiroModels(...args);
    },
  };
});

const { listModels } = await import("./model-list");
const { memoOf, rememberModels } = await import("./model-catalogue");
const { createAccount } = await import("./store/bound/accounts");

const HOUR = 60 * 60 * 1000;

async function seat() {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-kiro-list-")), "secret.json");
  writeFileSync(file, JSON.stringify({ apiKey: KIRO_STANDIN_KEY }), { mode: 0o600 });
  return await createAccount(`Kiro ${Math.random().toString(36).slice(2)}`, file, {
    provider: "kiro",
    providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
    modelMap: { default: "claude-sonnet-5.5" },
  });
}

afterEach(() => {
  vi.useRealTimers();
  seen.asked = 0;
  seen.reads = 0;
  seen.fail = false;
  seen.none = false;
});

describe("the pickers' catalogue on a Kiro seat", () => {
  it("is read from the seat, held as the memo, and never asks Claude Code", async () => {
    const account = await seat();
    const models = await listModels(account);
    expect(models.map((m) => m.value)).toEqual(["opus", "sonnet", "haiku", "auto"]);
    expect(models.map((m) => m.description)).toEqual([
      "Runs claude-opus-5.5 on Kiro now",
      "Runs claude-sonnet-5.5 on Kiro now",
      "Runs claude-haiku-5.5 on Kiro now",
      "Runs whichever model Kiro picks, and Kiro names none",
    ]);
    expect(memoOf(account.id)?.models).toEqual(models);
    expect(seen.asked).toBe(0);
    expect(seen.reads).toBe(1);
  });

  it("answers the memo while the seat can't be read, tries again only after a minute, and gives up two hours after the last good read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-11-19T09:00:00.000Z");
    vi.setSystemTime(t0);
    const account = await seat();
    const held = [{ value: "opus", displayName: "Opus", description: "Runs claude-opus-5.5 on Kiro now" }];
    rememberModels(account.id, held);
    seen.fail = true;
    // Past the hour: the memo answers, and a read behind it fails.
    vi.setSystemTime(t0 + HOUR + 1);
    expect(await listModels(account)).toEqual(held);
    await vi.waitFor(() => expect(seen.reads).toBe(1));
    // Within the minute after a failure, no read is tried.
    vi.setSystemTime(t0 + HOUR + 30_000);
    expect(await listModels(account)).toEqual(held);
    expect(seen.reads).toBe(1);
    // Two hours after the last good read, with refreshes failing, the pickers are told it can't be read.
    vi.setSystemTime(t0 + 2 * HOUR + 1);
    expect(await listModels(account)).toEqual([]);
    // The minute is up, so a read behind that look tries the seat again.
    await vi.waitFor(() => expect(seen.reads).toBe(2));
    expect(seen.asked).toBe(0);
  });

  it("answers no list, and holds none, where the seat serves no Claude model", async () => {
    const account = await seat();
    seen.none = true;
    expect(await listModels(account)).toEqual([]);
    expect(memoOf(account.id)).toBeUndefined();
    expect(seen.reads).toBe(1);
    // A minute's wait after that failure before the seat is read again.
    expect(await listModels(account)).toEqual([]);
    expect(seen.reads).toBe(1);
    expect(seen.asked).toBe(0);
  });
});
