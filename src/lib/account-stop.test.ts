import { describe, expect, it } from "vitest";
import { accountStopLine, credentialBody, credentialOf, credentialStop, credentialSubject, credentialTrail } from "./account-stop";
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
