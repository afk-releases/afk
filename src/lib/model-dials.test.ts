import { describe, expect, it } from "vitest";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Account } from "./domain/clients";
import { mapModel } from "./account-token";
import { kiroCatalogue } from "./kiro-catalogue";
import { holdSeatIds } from "./kiro-seat-held";
import { DIALS_EVENT, baseModelKey, resolveDials, runningDials, type Chain } from "./model-dials";

/*
 * The dials as pure functions over a chain literal (AFK-1112): what the
 * settings table and the catalogue memo would have handed `readChain`,
 * written out, so a rule of the chain is read here without a store.
 */

const OPUS = {
  value: "opus",
  displayName: "Opus",
  description: "",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
} as ModelInfo;
const SONNET = { value: "sonnet", displayName: "Sonnet", description: "", supportsEffort: true } as ModelInfo;
/** The one model the catalogue offers no levels for. */
const HAIKU = { value: "haiku", displayName: "Haiku", description: "" } as ModelInfo;
const FABLE = { value: "claude-fable-6", displayName: "Fable", description: "", supportsEffort: true } as ModelInfo;

const PRODUCT = { level: { kind: "product", id: "p1" }, name: "Shop" } as const;
const CLIENT = { level: { kind: "client", id: "c1" }, name: "Acme" } as const;
const ALL = { level: { kind: "all" }, name: "All clients" } as const;

function chain(values: Record<string, string>, over: Partial<Chain> = {}): Chain {
  return { levels: [PRODUCT, CLIENT, ALL], account: null, pool: [], values, catalogue: [OPUS, SONNET, HAIKU, FABLE], ...over };
}

describe("resolveDials", () => {
  it("takes the narrowest level first, its job before its base", () => {
    const values = {
      default_model: "haiku",
      "default_model.do": "opus",
      "default_model@client:c1": "sonnet",
    };
    expect(resolveDials(chain(values), "do")).toMatchObject({
      model: "sonnet",
      from: { model: { level: "client", name: "Acme", base: true } },
    });
    expect(resolveDials(chain({ ...values, "default_model.do@product:p1": "opus" }), "do").from.model).toEqual({
      level: "product",
      name: "Shop",
      base: false,
    });
  });

  it("reads a client's base model where a seed wrote it by baseModelKey, as the release proof's client's is (AFK-5519)", () => {
    const values = { default_model: "opus", [baseModelKey({ kind: "client", id: "c1" })]: "haiku" };
    expect(resolveDials(chain(values), "do")).toMatchObject({ model: "haiku", from: { model: { level: "client", name: "Acme", base: true } } });
  });

  it("skips a model the catalogue no longer offers, unless there is no catalogue", () => {
    const values = { "default_model.do@product:p1": "retired-model", "default_model.do": "opus" };
    expect(resolveDials(chain(values), "do").model).toBe("opus");
    expect(resolveDials(chain(values, { catalogue: [] }), "do").model).toBe("retired-model");
  });

  it("keeps a stored pick whose [1m] tag the catalogue has dropped, or the other way about (AFK-15171)", () => {
    const fable = { value: "claude-fable-5-1", displayName: "Fable", description: "" } as ModelInfo;
    const values = { "default_model.do@product:p1": "claude-fable-5-1[1m]", "default_model.do": "opus" };
    expect(resolveDials(chain(values, { catalogue: [OPUS, fable] }), "do").model).toBe("claude-fable-5-1[1m]");
    const tagged = { ...fable, value: "claude-fable-5-1[1m]" } as ModelInfo;
    expect(resolveDials(chain({ ...values, "default_model.do@product:p1": "claude-fable-5-1" }, { catalogue: [OPUS, tagged] }), "do").model).toBe("claude-fable-5-1");
    expect(resolveDials(chain({ ...values, "default_model.do@product:p1": "claude-fable-5-2[1m]" }, { catalogue: [OPUS, tagged] }), "do").model).toBe("opus");
  });

  it("skips, at a client's levels, a model its account can't run", () => {
    const account = { provider: "bedrock", modelMap: { opus: "anthropic.opus" } } as unknown as Account;
    const values = { "default_model.do@client:c1": "sonnet", "default_model.do": "haiku" };
    // All clients' rung is judged as it always was, and reaches the spawn.
    expect(resolveDials(chain(values, { account }), "do").model).toBe("haiku");
    expect(resolveDials(chain({ ...values, "default_model.do@client:c1": "opus" }, { account }), "do").model).toBe("opus");
  });

  it("falls to Fable for a standing role, and to nothing for a Do", () => {
    expect(resolveDials(chain({}), "product_manager")).toMatchObject({ model: "claude-fable-6", from: { model: { level: "role" } } });
    expect(resolveDials(chain({}, { catalogue: [] }), "product_manager").model).toBe("claude-fable-5-1");
    expect(resolveDials(chain({}), "do")).toMatchObject({ model: null, from: { model: null } });
  });

  it("puts a standing role on the strongest model its pool serves where no member serves Fable", () => {
    const kiro = { name: "Seat", provider: "kiro", modelMap: { "claude-opus-5-5": "claude-opus-5.5", "claude-sonnet-5-5": "claude-sonnet-5.5" } } as unknown as Account;
    const sonnetOnly = { name: "Seat", provider: "kiro", modelMap: { "claude-sonnet-5-5": "claude-sonnet-5.5" } } as unknown as Account;
    expect(resolveDials(chain({}, { account: kiro, pool: [kiro] }), "product_manager")).toMatchObject({ model: "opus", from: { model: { level: "role" } } });
    expect(resolveDials(chain({}, { account: sonnetOnly, pool: [sonnetOnly] }), "tech_lead").model).toBe("sonnet");
    // With no catalogue, afk's alias, which the seat's pins map.
    expect(resolveDials(chain({}, { account: kiro, pool: [kiro], catalogue: [] }), "product_manager").model).toBe("opus");
  });

  it("puts a role on the seat's newest Opus where a Kiro seat serves no Fable and its map holds no Opus (AFK-8555)", () => {
    const kiro = { id: "kiro-no-fable", name: "Seat", provider: "kiro", modelMap: { default: "claude-sonnet-5.5", haiku: "claude-haiku-5.5", "claude-sonnet-5-5": "claude-sonnet-5.5" } } as unknown as Account;
    const seat = [
      { id: "claude-opus-4.8", efforts: [] },
      { id: "claude-opus-5.5", efforts: ["low", "high"] },
      { id: "claude-sonnet-5.5", efforts: ["low", "high"] },
      { id: "claude-haiku-5.5", efforts: [] },
    ];
    holdSeatIds(kiro.id, seat.map((m) => m.id));
    const dials = resolveDials(chain({}, { account: kiro, pool: [kiro], catalogue: kiroCatalogue(seat) }), "product_manager");
    expect(dials).toMatchObject({ model: "opus", from: { model: { level: "role" } } });
    expect(mapModel(kiro, dials.model)).toBe("claude-opus-5.5");
  });

  it("reaches the seat's newest Opus from what the account keeps, before this process has read the seat (AFK-8555)", () => {
    const kiro = {
      id: "kiro-restarted",
      name: "Seat",
      provider: "kiro",
      modelMap: { default: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" },
      providerSettings: { served: { ids: ["claude-opus-5.5", "claude-sonnet-5.5", "claude-haiku-5.5"], at: "2026-11-19T00:00:00.000Z" } },
    } as unknown as Account;
    // Nothing held in memory, as after a restart, and no catalogue fetched yet.
    const dials = resolveDials(chain({}, { account: kiro, pool: [kiro], catalogue: [] }), "tech_lead");
    expect(dials.model).toBe("opus");
    expect(mapModel(kiro, dials.model)).toBe("claude-opus-5.5");
  });

  it("keeps a role on Fable where any member serves it, even behind a Kiro seat", () => {
    const kiro = { name: "Seat", provider: "kiro", modelMap: { "claude-opus-5-5": "claude-opus-5.5" } } as unknown as Account;
    const subscription = { name: "Max", provider: "subscription", modelMap: {} } as unknown as Account;
    expect(resolveDials(chain({}, { account: kiro, pool: [kiro, subscription] }), "product_manager").model).toBe("claude-fable-6");
    // A pool that serves none of them keeps Fable, and the spawn says why.
    const none = { name: "Empty", provider: "kiro", modelMap: {} } as unknown as Account;
    expect(resolveDials(chain({}, { account: none, pool: [none] }), "product_manager").model).toBe("claude-fable-6");
  });

  it("lets a model stored for a role win over its pool's default", () => {
    const kiro = { name: "Seat", provider: "kiro", modelMap: { "claude-opus-5-5": "claude-opus-5.5", "claude-sonnet-5-5": "claude-sonnet-5.5" } } as unknown as Account;
    const values = { "default_model.product_manager@product:p1": "sonnet" };
    expect(resolveDials(chain(values, { account: kiro, pool: [kiro] }), "product_manager")).toMatchObject({ model: "sonnet", from: { model: { level: "product" } } });
  });

  it("walks effort on its own, and clamps it to the model", () => {
    const values = { "default_model.do": "opus", "default_effort@product:p1": "max" };
    expect(resolveDials(chain(values), "do")).toMatchObject({
      effort: "max",
      nominated: "max",
      from: { model: { level: "all" }, effort: { level: "product", base: true } },
    });
    // Haiku takes no effort, so none is sent, but the nomination stands.
    expect(resolveDials(chain({ ...values, "default_model.do": "haiku" }), "do")).toMatchObject({ effort: null, nominated: "max" });
    // A model that takes effort without naming its levels takes all five.
    expect(resolveDials(chain({ ...values, "default_model.do": "sonnet" }), "do").effort).toBe("max");
  });

  it("reads an effort this version can't mean anything by as unset", () => {
    expect(resolveDials(chain({ "default_effort.do": "ludicrous", default_effort: "low" }), "do").nominated).toBe("low");
  });
});

describe("runningDials", () => {
  const dials = (model: string | null, effort: string | null) => ({ type: DIALS_EVENT, payload: { model, effort } });

  it("is unknown where no spawn recorded its dials", () => {
    expect(runningDials([])).toBeNull();
    expect(runningDials([{ type: "model_changed", payload: { model: "opus" } }])).toBeNull();
  });

  it("is the last spawn's dials, moved by every switch after it", () => {
    expect(
      runningDials([
        dials("haiku", null),
        { type: "model_changed", payload: { model: "sonnet" } },
        dials("opus", "high"),
        { type: "model_changed", payload: { model: "sonnet" } },
        { type: "effort_changed", payload: { effort: "low" } },
        { type: "effort_changed", payload: { effort: null } },
      ]),
    ).toEqual({ model: "sonnet", effort: null });
  });
});
