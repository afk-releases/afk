import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckReport } from "./account-check";
import type { Account } from "./domain/clients";

/* AFK-7878: a draft's check nobody reads back, its dialog closed, is dropped once it is past keeping, as the next
   check starts; a check under way, and one that ended inside KEPT_MS, stay. */
const report: CheckReport = { signedIn: false, error: null, refused: false, problems: [], rows: [], checkedAt: "2026-11-19T10:00:00.000Z" };
const held = vi.hoisted(() => ({ never: false }));
vi.mock("./account-check", () => ({
  checkAccount: async () => report,
  checkDraft: async () => (held.never ? await new Promise<CheckReport>(() => {}) : report),
}));

const { KEPT_MS, accountCheck, draftCheck, startAccountCheck, startDraftCheck } = await import("./account-checks");

const draft = { name: "Draft", provider: "subscription", secret: { token: "t" }, providerSettings: {}, modelMap: {} } as unknown as Parameters<typeof startDraftCheck>[1];
const stored = { id: crypto.randomUUID(), name: "Stored" } as Account;
const kept = () => (globalThis as unknown as { __afkAccountChecks: Map<string, unknown> }).__afkAccountChecks;

afterEach(() => {
  vi.useRealTimers();
  held.never = false;
});

describe("the kept checks' sweep", () => {
  it("drops an ended draft check nobody read once past KEPT_MS, and keeps one under way or ended inside it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.parse("2026-11-19T10:00:00.000Z");
    vi.setSystemTime(t0);
    const unread = crypto.randomUUID();
    await startDraftCheck(unread, draft);
    held.never = true;
    const running = crypto.randomUUID();
    void startDraftCheck(running, draft);
    held.never = false;
    expect(kept().has(`draft:${unread}`)).toBe(true);

    vi.setSystemTime(t0 + KEPT_MS + 1);
    await startAccountCheck(stored);
    expect(kept().has(`draft:${unread}`)).toBe(false);
    expect(draftCheck(running)?.state).toBe("checking");

    // The stored account's check ended just now, inside KEPT_MS, so the next start leaves it.
    vi.setSystemTime(t0 + KEPT_MS + 60_000);
    await startDraftCheck(crypto.randomUUID(), draft);
    expect(accountCheck(stored.id)?.state).toBe("done");
    expect(draftCheck(running)?.state).toBe("checking");
  });
});
