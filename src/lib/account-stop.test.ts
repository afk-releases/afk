import { describe, expect, it } from "vitest";
import { accountStopLine, credentialBody, credentialOf, credentialStop, credentialSubject, credentialTrail, tradeBody, tradeSubject } from "./account-stop";
import type { Account } from "./domain/clients";

/**
 * The credential whys' words (AFK-1983), as AFK-8032 names a Kiro account's
 * credential: "Kiro key" or "Kiro sign-in", never "Claude key", and every
 * credential item's trail by the provider's short name.
 */

const mark = { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Seat", by: "p1", at: "2026-11-23T09:00:00.000Z" };
const base = { credentialUnreadable: null, tokenRefusedAt: null, holder: { id: "p1", name: "Ada" } } satisfies Partial<Account>;
const key = { ...base, provider: "kiro" as const, providerSettings: {} };
const signIn = { ...base, provider: "kiro" as const, providerSettings: { signIn: mark } };
const claude = { ...base, provider: "subscription" as const, providerSettings: {} };
const unreadable = { at: "2026-11-23T10:00:00.000Z", why: "gone" };

describe("a Kiro account's credential whys (AFK-8032)", () => {
  it("call a key the Kiro key and a sign-in the Kiro sign-in, never a Claude key", () => {
    expect(accountStopLine("Seat", credentialStop({ ...key, credentialUnreadable: unreadable })!)).toBe("Seat's Kiro key can't be read · paste one in Settings");
    expect(accountStopLine("Seat", credentialStop({ ...signIn, credentialUnreadable: unreadable })!)).toBe("Seat's Kiro sign-in can't be read · sign in again in Settings");
    expect(credentialSubject("Seat", credentialOf(key), "unreadable")).toBe("Seat's Kiro key can't be read");
    expect(credentialSubject("Seat", credentialOf(signIn), "unreadable")).toBe("Seat's Kiro sign-in can't be read");
    expect(credentialBody("Seat", credentialOf(key), "unreadable", null)[0]).toContain("afk couldn't read Seat's Kiro key");
    expect(credentialBody("Seat", credentialOf(signIn), "unreadable", null, "Ada")[0]).toContain("afk couldn't read Seat's Kiro sign-in");
    for (const a of [key, signIn]) {
      const words = [
        accountStopLine("Seat", credentialStop({ ...a, credentialUnreadable: unreadable })!),
        accountStopLine("Seat", credentialStop({ ...a, tokenRefusedAt: "2026-11-23T10:00:00.000Z" })!),
        ...credentialBody("Seat", credentialOf(a), "unreadable", null),
        ...credentialBody("Seat", credentialOf(a), "refused", null),
      ].join(" ");
      expect(words).not.toContain("Claude");
    }
  });

  it("send a sign-in's holder to sign in again where a key's says paste one", () => {
    expect(accountStopLine("Seat", credentialStop({ ...signIn, tokenRefusedAt: "2026-11-23T10:00:00.000Z" })!)).toBe("Kiro refused Seat's sign-in · sign in again in Settings");
    expect(accountStopLine("Seat", credentialStop({ ...key, tokenRefusedAt: "2026-11-23T10:00:00.000Z" })!)).toBe("Kiro refused Seat's key · paste a fresh one in Settings");
    expect(credentialBody("Seat", credentialOf(signIn), "refused", null, "Ada")[0]).toContain("Ada signs in again in Settings › Model accounts");
    expect(credentialBody("Seat", credentialOf(signIn), "refused", null, "Ada")[0]).not.toContain("paste");
  });

  it("keep a Claude account's words as they were", () => {
    expect(accountStopLine("Sub", credentialStop({ ...claude, credentialUnreadable: unreadable })!)).toBe("Sub's Claude token can't be read · paste one in Settings");
    expect(credentialSubject("Sub", credentialOf(claude), "refused")).toBe("Claude refused Sub's token");
  });

  it("name every credential item's trail by the provider's short name", () => {
    expect(credentialTrail("kiro")).toBe("Kiro account");
    expect(credentialTrail("subscription")).toBe("Claude account");
    expect(credentialTrail("bedrock")).toBe("Bedrock account");
  });

  it("order the stops: unreadable, then an ended sign-in, a renewal's defect, and a refusal last", () => {
    const ended = { ...signIn, providerSettings: { signIn: { ...mark, endedAt: "2026-11-23T10:00:00.000Z", fault: { at: "x", why: "Identity Center answered http_503" } } }, tokenRefusedAt: "2026-11-23T10:00:00.000Z" };
    expect(credentialStop({ ...ended, credentialUnreadable: unreadable })?.kind).toBe("unreadable");
    expect(credentialStop(ended)).toEqual({ kind: "signedOut", holder: "Ada" });
    expect(credentialStop({ ...ended, providerSettings: { signIn: { ...ended.providerSettings.signIn, endedAt: null } } })).toEqual({
      kind: "renewal",
      why: "Identity Center answered http_503",
    });
    // A key has no sign-in to end, whatever its settings say.
    expect(credentialStop({ ...key, tokenRefusedAt: "t" })?.kind).toBe("refused");
  });
});

describe("a Roles Anywhere trade failing in a cell (AFK-15210)", () => {
  const bedrock = { ...base, provider: "bedrock" as const, providerSettings: {} };
  const trade = { cell: "Fixture cell", since: "2026-12-24T11:04:00.000Z", why: "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com" };
  const refusedAt = "2026-11-23T10:00:00.000Z";

  it.each([
    ["an unreadable credential", { ...bedrock, credentialUnreadable: unreadable }, trade, "unreadable"],
    ["an ended sign-in", { ...signIn, providerSettings: { signIn: { ...mark, endedAt: refusedAt } } }, trade, "signedOut"],
    ["a renewal's defect", { ...signIn, providerSettings: { signIn: { ...mark, fault: { at: "x", why: "Identity Center answered http_503" } } } }, trade, "renewal"],
    ["the trade, over a refusal", { ...bedrock, tokenRefusedAt: refusedAt }, trade, "trade"],
    ["the trade alone", bedrock, trade, "trade"],
    ["a refusal, with no trade failing", { ...bedrock, tokenRefusedAt: refusedAt }, null, "refused"],
  ] as const)("says %s first", (_, account, fault, kind) => {
    expect(credentialStop(account, fault)?.kind).toBe(kind);
  });

  it("holds nothing with no stop and no trade", () => {
    expect(credentialStop(bedrock)).toBeNull();
  });

  it("queues work under a line naming the account and the cell whose gateway can't get AWS credentials for it", () => {
    expect(accountStopLine("Bedrock EU", { kind: "trade", ...trade })).toBe("Bedrock EU waits on the gateway in Fixture cell, which can't get AWS credentials for it");
  });

  it("says so in the credential item's subject", () => {
    expect(tradeSubject("Bedrock EU", trade)).toBe("The gateway in Fixture cell can't get AWS credentials for Bedrock EU");
  });

  it("says in its pane when it began failing, what waits, that only a working trade clears it, and the agent's words", () => {
    expect(tradeBody("Bedrock EU", trade)).toEqual([
      "The gateway in Fixture cell can't trade Bedrock EU's IAM Roles Anywhere certificate for AWS credentials, and has failed since 11:04 UTC on 24 Dec, so nothing on it can start there. " +
        "Clients' work on it in Fixture cell waits in place and starts by itself once a trade there works: the cell's agent tries every two minutes.",
      trade.why,
    ]);
  });
});
