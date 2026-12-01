import { describe, expect, it } from "vitest";
import { geographyOf, idOutsideResidency, outsideResidency, residencyOf, residencyRefusal } from "./bedrock-residency";
import { profileDestinations } from "./bedrock-access";
import { checkProblems, withProvider, type CheckRow } from "./account-check";
import { mapModel } from "./account-token";
import { readProviderSettings } from "./account-fields";
import type { Account } from "./domain/clients";

/* AFK-2152: a Bedrock account's residency, at Check and at spawn. */
const account = (extra: Partial<Account> = {}): Account => ({
  id: "a",
  name: "Northwind Bedrock",
  provider: "bedrock",
  tokenPath: "/x",
  providerSettings: { region: "eu-west-2" },
  modelMap: {
    "claude-haiku-4-5": "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
    "claude-sonnet-4-6": "eu.anthropic.claude-sonnet-4-6",
  },
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: null, weekly: null, monthly: null },
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-10-30T00:00:00.000Z",
  ...extra,
});

describe("a Region's geography", () => {
  it("is the narrowest AWS profile prefix that holds it", () => {
    expect(geographyOf("eu-west-2")).toBe("eu");
    expect(geographyOf("us-east-1")).toBe("us");
    expect(geographyOf("us-gov-west-1")).toBe("us-gov");
    expect(geographyOf("ap-northeast-1")).toBe("jp");
    expect(geographyOf("ap-southeast-2")).toBe("au");
    expect(geographyOf("ap-south-1")).toBe("apac");
    expect(geographyOf("sa-east-1")).toBeNull();
  });

  it("reads an account with no residency set as Geography", () => {
    expect(residencyOf({ region: "eu-west-2" })).toBe("geography");
    expect(residencyOf({ region: "eu-west-2", residency: "in_region" })).toBe("in_region");
  });
});

describe("destinations against the mode", () => {
  it("allows the account's geography under Geography, and names the Regions outside it", () => {
    expect(outsideResidency(["eu-west-1", "eu-central-1", "eu-west-2"], "geography", "eu-west-2")).toEqual([]);
    expect(outsideResidency(["eu-west-2", "us-east-1", "ap-northeast-1"], "geography", "eu-west-2")).toEqual(["us-east-1", "ap-northeast-1"]);
  });

  it("allows only the Region called under In-Region, and anything under Global", () => {
    expect(outsideResidency(["eu-west-2"], "in_region", "eu-west-2")).toEqual([]);
    expect(outsideResidency(["eu-west-2", "eu-west-1"], "in_region", "eu-west-2")).toEqual(["eu-west-1"]);
    expect(outsideResidency(["us-east-1", "ap-south-1"], "global", "eu-west-2")).toEqual([]);
  });

  it("keeps Tokyo to Japan, so the apac. profile's other Regions are outside it", () => {
    expect(outsideResidency(["ap-northeast-1", "ap-northeast-3"], "geography", "ap-northeast-1")).toEqual([]);
    expect(outsideResidency(["ap-northeast-1", "ap-southeast-1"], "geography", "ap-northeast-1")).toEqual(["ap-southeast-1"]);
    // Mumbai's geography is Asia Pacific, which takes in Tokyo's and Sydney's Regions.
    expect(outsideResidency(["ap-south-1", "ap-northeast-1", "ap-southeast-2"], "geography", "ap-south-1")).toEqual([]);
  });
});

describe("an ID by its prefix, as a spawn judges it", () => {
  it("passes a bare ID and the Region's own geographic profile under Geography", () => {
    expect(idOutsideResidency("anthropic.claude-opus-5-5", "geography", "eu-west-2")).toBeNull();
    expect(idOutsideResidency("eu.anthropic.claude-sonnet-4-6", "geography", "eu-west-2")).toBeNull();
    expect(idOutsideResidency("global.anthropic.claude-sonnet-4-6", "geography", "eu-west-2")).toBe("any Region");
    expect(idOutsideResidency("us.anthropic.claude-sonnet-4-6", "geography", "eu-west-2")).toBe("the US Regions");
    expect(idOutsideResidency("apac.anthropic.claude-sonnet-4-6", "geography", "ap-northeast-1")).toBe("the Asia Pacific Regions");
    expect(idOutsideResidency("jp.anthropic.claude-sonnet-4-6", "geography", "ap-northeast-1")).toBeNull();
    expect(idOutsideResidency("us-gov.anthropic.claude-sonnet-4-6", "geography", "us-gov-west-1")).toBeNull();
  });

  it("passes only a bare ID under In-Region, and everything under Global", () => {
    expect(idOutsideResidency("anthropic.claude-opus-5-5", "in_region", "eu-west-2")).toBeNull();
    expect(idOutsideResidency("eu.anthropic.claude-sonnet-4-6", "in_region", "eu-west-2")).toBe("the EU Regions");
    expect(idOutsideResidency("global.anthropic.claude-fable-5-1", "global", "eu-west-2")).toBeNull();
  });

  it("fails closed on a prefix it doesn't know", () => {
    expect(idOutsideResidency("mars.anthropic.claude-sonnet-4-6", "geography", "eu-west-2")).toBe("Regions its ID doesn't say");
    expect(idOutsideResidency("mars.anthropic.claude-sonnet-4-6", "global", "eu-west-2")).toBeNull();
  });

  it("lets an application profile's ARN through only under Global, since only a call reads its reach", () => {
    const arn = "arn:aws:bedrock:eu-west-2:123456789012:application-inference-profile/abc";
    expect(idOutsideResidency(arn, "geography", "eu-west-2")).toMatch(/application inference profile/);
    expect(idOutsideResidency(arn, "global", "eu-west-2")).toBeNull();
  });
});

describe("the spawn guard", () => {
  const globalSonnet = account({
    modelMap: {
      "claude-haiku-4-5": "eu.anthropic.claude-haiku-4-5-20251001-v1:0",
      "claude-fable-5-1": "global.anthropic.claude-fable-5-1",
    },
  });

  it("refuses a model outside the residency, naming the account, the model and the mode", () => {
    expect(() => mapModel(globalSonnet, "claude-fable-5-1")).toThrow(
      "Northwind Bedrock (Amazon Bedrock) maps claude-fable-5-1 (global.anthropic.claude-fable-5-1), which reaches any Region, " +
        "outside its residency (Geography: the EU Regions). Map it to a profile within it, or change the account's Residency in Settings › Model accounts.",
    );
    // A model within it still runs, since Fable is no alias's pin.
    expect(mapModel(globalSonnet, "claude-haiku-4-5")).toBe("eu.anthropic.claude-haiku-4-5-20251001-v1:0");
  });

  it("refuses every spawn while an alias pin the launch carries is outside it", () => {
    const pinned = account({
      modelMap: { "claude-haiku-4-5": "eu.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-sonnet-4-6": "global.anthropic.claude-sonnet-4-6" },
    });
    expect(() => mapModel(pinned, "claude-haiku-4-5")).toThrow(/maps global\.anthropic\.claude-sonnet-4-6, which reaches any Region/);
    expect(() => mapModel(pinned, undefined)).toThrow(/outside its residency \(Geography: the EU Regions\)/);
    expect(() => mapModel(pinned, "haiku")).toThrow(/outside its residency/);
  });

  it("lets it all through under Global, and judges nothing off Bedrock", () => {
    const global = { ...globalSonnet, providerSettings: { region: "eu-west-2", residency: "global" as const } };
    expect(mapModel(global, "claude-fable-5-1")).toBe("global.anthropic.claude-fable-5-1");
    expect(residencyRefusal({ ...globalSonnet, provider: "vertex" }, [{ model: "x", id: "global.x" }])).toBeNull();
  });

  it("refuses the Region's own geographic profile under In-Region", () => {
    const strict = account({ providerSettings: { region: "eu-west-2", residency: "in_region" } });
    expect(() => mapModel(strict, "claude-haiku-4-5")).toThrow(/outside its residency \(In-Region: eu-west-2 alone\)/);
  });
});

describe("Check's reading of a profile", () => {
  const stand = (answer: [number, unknown]) => {
    const urls: string[] = [];
    const doFetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(answer[1]), { status: answer[0] });
    }) as unknown as typeof fetch;
    return { urls, doFetch };
  };
  const iam = { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" };

  it("names the Regions GetInferenceProfile routes to", async () => {
    const { urls, doFetch } = stand([
      200,
      {
        models: [
          { modelArn: "arn:aws:bedrock:eu-west-2::foundation-model/anthropic.claude-sonnet-4-6" },
          { modelArn: "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6" },
          { modelArn: "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6" },
        ],
      },
    ]);
    expect(await profileDestinations(iam, "eu-west-2", "global.anthropic.claude-sonnet-4-6", doFetch)).toEqual(["eu-west-2", "us-east-1"]);
    expect(urls[0]).toBe("https://bedrock.eu-west-2.amazonaws.com/inference-profiles/global.anthropic.claude-sonnet-4-6");
  });

  it("reads a bare ID, which has no profile, as the Region called, and a refusal as unknown", async () => {
    expect(await profileDestinations(iam, "eu-west-2", "anthropic.claude-opus-5-5", stand([400, { message: "invalid" }]).doFetch)).toEqual(["eu-west-2"]);
    expect(await profileDestinations(iam, "eu-west-2", "eu.x", stand([403, { message: "denied" }]).doFetch)).toBeNull();
    // A prefixed ID Bedrock doesn't know is left to its prefix, as the spawn guard judges it.
    expect(await profileDestinations(iam, "eu-west-2", "global.x", stand([404, { message: "no such profile" }]).doFetch)).toBeNull();
  });

  it("calls out a row outside the residency, worded like the other rows", () => {
    const rows: CheckRow[] = [
      { model: "claude-sonnet-4-6", usedBy: ["Do"], mapped: "global.anthropic.claude-sonnet-4-6", served: true, autoMode: true },
      { model: "claude-haiku-4-5", usedBy: ["rest verdicts"], mapped: "eu.anthropic.claude-haiku-4-5-20251001-v1:0", served: true, autoMode: true },
    ];
    const said = {
      served: new Map(),
      outside: new Map([["global.anthropic.claude-sonnet-4-6", "us-east-1, us-west-2, ap-northeast-1"]]),
    };
    const out = withProvider(rows, said);
    expect(out[0].outside).toBe("us-east-1, us-west-2, ap-northeast-1");
    expect(out[1].outside).toBeUndefined();
    expect(checkProblems(account(), out, true)).toEqual([
      "global.anthropic.claude-sonnet-4-6 reaches us-east-1, us-west-2, ap-northeast-1, outside this account's residency (Geography: the EU Regions), so Do won't start.",
    ]);
  });
});

describe("the Residency setting", () => {
  it("is taken on a Bedrock account, and refused where it names no mode", () => {
    expect(readProviderSettings("bedrock", { region: "eu-west-2", residency: "in_region" })).toEqual({ settings: { region: "eu-west-2", residency: "in_region" } });
    expect(readProviderSettings("bedrock", { region: "eu-west-2" })).toEqual({ settings: { region: "eu-west-2" } });
    expect(readProviderSettings("bedrock", { region: "eu-west-2", residency: "eu" })).toEqual({ error: "Residency must be one of in_region, geography, global." });
  });
});
