import { describe, expect, it } from "vitest";
import { makeRules } from "../redaction";
import { redactHistory } from "./redact";

describe("query_history's rows, redacted (AFK-994)", () => {
  it("takes secrets out of every value in a row, however deep, and counts them", () => {
    const rules = makeRules([["issued-credential-123456", "credential API_KEY"]]);
    const result = redactHistory(
      {
        columns: ["seq", "payload"],
        rows: [
          [1, { type: "user_input", text: "here: AKIAIOSFODNN7EXAMPLE" }],
          [2, { message: { content: [{ text: "issued-credential-123456" }] } }],
          [3, { text: "already [redacted: npm token …5678]" }],
        ],
        ms: 1,
      },
      rules,
    );
    expect(JSON.stringify(result.rows)).not.toMatch(/AKIAIOSFODNN7EXAMPLE|issued-credential/);
    expect(result.rows[1]).toEqual([2, { message: { content: [{ text: "[redacted: credential API_KEY …3456]" }] } }]);
    expect(result.redacted).toBe(3);
  });

  it("takes them out of a row cut short, as the JSON text it is", () => {
    const result = redactHistory(
      { columns: [], rows: [{ cut: true, length: 99_999, json: '{"payload":{"text":"-----BEGIN PRIVATE KEY-----\\nMIIEv' }], ms: 1 },
      makeRules([]),
    );
    expect(result.rows[0]).toEqual({ cut: true, length: 99_999, json: '{"payload":{"text":"[redacted: private key]' });
    expect(result.redacted).toBe(1);
  });
});
