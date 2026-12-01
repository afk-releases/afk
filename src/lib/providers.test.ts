import { describe, expect, it } from "vitest";
import { ACCOUNT_PROVIDERS, credentialNoun, isPaidProvider, isScriptedProvider, OFFERED_PROVIDERS, PROVIDER_LABEL, providerHasHolder, providerMapsModels, providerTakesKeyless, refuserOf, runsClaudeCode } from "./domain/clients";
import { API_PROVIDERS } from "./account-fields";

/*
 * AFK-2047: what each provider is reads from one row. This pins every
 * predicate and list to exactly what the hand-written comparisons said
 * before the record, provider by provider, so a misread row can't hand a
 * session another credential's shape, a model map it hasn't, or a holder.
 */
const WAS = {
  subscription: { paid: false, scripted: false, maps: false, keyless: false, holder: true, noun: "token", refuser: "Claude", label: "Claude subscription" },
  anthropic: { paid: true, scripted: false, maps: false, keyless: false, holder: false, noun: "key", refuser: "Anthropic", label: "Anthropic API key" },
  bedrock: { paid: true, scripted: false, maps: true, keyless: true, holder: false, noun: "key", refuser: "Bedrock", label: "Amazon Bedrock" },
  vertex: { paid: true, scripted: false, maps: true, keyless: true, holder: false, noun: "key", refuser: "Google Cloud", label: "Google Cloud Agent Platform" },
  foundry: { paid: true, scripted: false, maps: true, keyless: false, holder: false, noun: "key", refuser: "Foundry", label: "Microsoft Foundry" },
  scripted: { paid: false, scripted: true, maps: false, keyless: false, holder: false, noun: "script", refuser: "afk's scripted CLI", label: "Scripted CLI (no model)" },
  // AFK-6738: a Kiro seat's key, held by the person whose seat it is, with Kiro's own model IDs.
  kiro: { paid: false, scripted: false, maps: true, keyless: false, holder: true, noun: "key", refuser: "Kiro", label: "Kiro" },
} as const;

describe("one row per provider", () => {
  it.each(ACCOUNT_PROVIDERS)("%s reads as it did before the record", (p) => {
    expect({
      paid: isPaidProvider(p),
      scripted: isScriptedProvider(p),
      maps: providerMapsModels(p),
      keyless: providerTakesKeyless(p),
      holder: providerHasHolder(p),
      noun: credentialNoun(p),
      refuser: refuserOf(p),
      label: PROVIDER_LABEL[p],
    }).toEqual(WAS[p]);
  });

  it("offers and takes the providers it did, in the same order", () => {
    expect(OFFERED_PROVIDERS).toEqual(["subscription", "anthropic", "bedrock", "foundry", "kiro"]);
    expect(API_PROVIDERS).toEqual(["subscription", "anthropic", "bedrock", "vertex", "foundry", "kiro"]);
  });

  it("runs Claude Code on every provider but Kiro (AFK-6738)", () => {
    expect(ACCOUNT_PROVIDERS.filter((p) => !runsClaudeCode(p))).toEqual(["kiro"]);
  });
});
