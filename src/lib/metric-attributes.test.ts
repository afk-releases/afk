// What a health metric may carry (AFK-2223): the list every attribute is held
// to, and the values a metric may never carry, whatever its key.

import { describe, expect, it } from "vitest";
import { POINT_ATTRIBUTES, RESOURCE_ATTRIBUTES, attributeRefusal, attributesRefusal } from "./metric-attributes";
import { makeRules } from "./redaction";

// Built, not written, so the landing's secret scan sees no literal: a fake, never a key.
const SECRET = ["sk", "test", "metrics", "0123456789abcdef"].join("-");
const rules = makeRules([[SECRET, "a test secret"]]);

describe("the attribute list", () => {
  it("names the installation, the replica, a cell, a clock, a route, a job and an outcome, and nothing of the record", () => {
    expect([...RESOURCE_ATTRIBUTES, ...POINT_ATTRIBUTES]).toEqual([
      "service.name",
      "service.version",
      "service.instance.id",
      "afk.installation",
      "afk.cell",
      "afk.clock",
      "http.route",
      "http.request.method",
      "afk.job",
      "afk.outcome",
      "afk.siem.sink",
      "afk.token.type",
      "afk.wait",
    ]);
    for (const key of [...RESOURCE_ATTRIBUTES, ...POINT_ATTRIBUTES]) expect(key).not.toMatch(/client|product|todo|session|person|user/);
  });

  it("refuses an attribute outside the list", () => {
    expect(attributeRefusal("afk.product.id", "x", POINT_ATTRIBUTES, rules)).toBe("afk.product.id is not an attribute a metric may carry");
    expect(attributeRefusal("afk.installation", "acme", POINT_ATTRIBUTES, rules)).toMatch(/not an attribute/);
    expect(attributesRefusal({ "afk.clock": "ready sweep", "afk.client": "x" }, POINT_ATTRIBUTES, rules)).toMatch(/afk.client/);
  });

  it("refuses a value carrying a test secret, an id or a ref, or one longer than a name", () => {
    expect(attributeRefusal("afk.clock", `ready ${SECRET}`, POINT_ATTRIBUTES, rules)).toBe("afk.clock carries a secret");
    expect(attributeRefusal("afk.outcome", "landed by 0b924e53-3f78-42bc-9043-e17d82ac04ac", POINT_ATTRIBUTES, rules)).toBe("afk.outcome carries an id");
    expect(attributeRefusal("afk.outcome", "failed on FIX-12", POINT_ATTRIBUTES, rules)).toBe("afk.outcome carries a ref");
    expect(attributeRefusal("afk.job", "x".repeat(121), POINT_ATTRIBUTES, rules)).toBe("afk.job is longer than a name");
  });

  it("lets through what a metric is made of", () => {
    expect(attributesRefusal({ "http.route": "/api/todos/[id]", "http.request.method": "GET", "afk.outcome": "ok" }, POINT_ATTRIBUTES, rules)).toBeNull();
    expect(attributesRefusal({ "afk.clock": "SIEM export", "afk.cell": "local", "afk.job": "ops_manager", "afk.wait": "turn" }, POINT_ATTRIBUTES, rules)).toBeNull();
    expect(attributesRefusal({ "service.name": "afk", "service.instance.id": "afk-hub-7d9f-x2", "afk.installation": "afk-production" }, RESOURCE_ATTRIBUTES, rules)).toBeNull();
  });
});
