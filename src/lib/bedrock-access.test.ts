import { describe, expect, it } from "vitest";
import { apiKeyHomeRegion, foundationModelId, modelServed } from "./bedrock-access";
import { checkProblems, withProvider } from "./account-check";
import type { Account } from "./domain/clients";

/* AFK-841: Bedrock's own part of Check, against a stand-in Bedrock. */
type Seen = { url: string; init: RequestInit };
function bedrock(answer: (url: string) => [number, unknown]) {
  const seen: Seen[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const [status, body] = answer(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { seen, doFetch };
}

const iam = { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" };
const key = { bearerToken: "ABSKexample" };

describe("Bedrock's answer for a model", () => {
  it("calls Converse once, signed with the IAM keys, the model's colon encoded on the wire", async () => {
    const { seen, doFetch } = bedrock(() => [200, { output: {} }]);
    const r = await modelServed(iam, "eu-west-2", "eu.anthropic.claude-haiku-4-5-20251001-v1:0", doFetch);
    expect(r).toEqual({ served: true, reason: null, refusedCredential: false });
    expect(seen[0].url).toBe(
      "https://bedrock-runtime.eu-west-2.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1%3A0/converse",
    );
    const auth = (seen[0].init.headers as Record<string, string>).authorization;
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/eu-west-2\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it("sends an API key as a bearer token", async () => {
    const { seen, doFetch } = bedrock(() => [200, {}]);
    await modelServed(key, "eu-north-1", "eu.anthropic.claude-haiku-5-5", doFetch);
    expect((seen[0].init.headers as Record<string, string>).authorization).toBe("Bearer ABSKexample");
  });

  it("names an unaccepted agreement as the reason a model isn't served", async () => {
    const { seen, doFetch } = bedrock((url) =>
      url.includes("/converse")
        ? [403, { message: "Model access is denied: eu.anthropic.claude-haiku-5-5 is not available for this account." }] // gitleaks:allow
        : [200, { agreementAvailability: { status: "NOT_AVAILABLE" } }],
    );
    const r = await modelServed(iam, "eu-west-2", "eu.anthropic.claude-haiku-5-5", doFetch);
    expect(r.served).toBe(false);
    expect(r.refusedCredential).toBe(false);
    expect(r.reason).toMatch(/agreement isn't accepted/);
    expect(seen[1].url).toBe("https://bedrock.eu-west-2.amazonaws.com/foundation-model-availability/anthropic.claude-haiku-5-5");
  });

  it("says AWS withholds a model whose agreement is accepted, as AFK-838's account met", async () => {
    const { doFetch } = bedrock((url) =>
      url.includes("/converse")
        ? [403, { message: "anthropic.claude-opus-5-5 is not available for this account." }]
        : [200, { agreementAvailability: { status: "AVAILABLE" } }],
    );
    const r = await modelServed(iam, "eu-west-2", "eu.anthropic.claude-opus-5-5", doFetch);
    expect(r.reason).toMatch(/though its agreement is accepted/);
  });

  it("reads any other 403 as a refused credential", async () => {
    const { doFetch } = bedrock(() => [403, { message: "The security token included in the request is invalid." }]);
    const r = await modelServed(iam, "eu-west-2", "eu.anthropic.claude-haiku-5-5", doFetch);
    expect(r).toMatchObject({ served: false, refusedCredential: true });
  });

  it("finds the Region a refused API key works in", async () => {
    const { doFetch } = bedrock((url) => (url.startsWith("https://bedrock.eu-north-1.") ? [200, { modelSummaries: [] }] : [403, {}]));
    expect(await apiKeyHomeRegion(key, "eu-west-2", doFetch)).toBe("eu-north-1");
    const none = bedrock(() => [403, {}]);
    expect(await apiKeyHomeRegion(key, "eu-west-2", none.doFetch)).toBeNull();
  });

  it("reads an inference profile's foundation model", () => {
    expect(foundationModelId("global.anthropic.claude-fable-5-1")).toBe("anthropic.claude-fable-5-1");
    expect(foundationModelId("anthropic.claude-sonnet-5")).toBe("anthropic.claude-sonnet-5");
  });
});

describe("Check's rows on Bedrock", () => {
  it("takes Bedrock's word over the catalogue's, and says why in the problem", () => {
    const account = { name: "Northwind Bedrock", provider: "bedrock" } as Account;
    const rows = withProvider(
      [
        { model: "claude-opus-5-5", usedBy: ["Do"], mapped: "eu.opus55", served: true, autoMode: true },
        { model: "haiku", usedBy: ["rest verdicts"], mapped: "eu.haiku45", served: true, autoMode: false },
      ],
      {
        served: new Map([
          ["eu.opus55", { served: false, reason: "its model agreement isn't accepted in this AWS account", refusedCredential: false }],
          ["eu.haiku45", { served: true, reason: null, refusedCredential: false }],
        ]),
      },
    );
    expect(rows.map((r) => r.served)).toEqual([false, true]);
    expect(checkProblems(account, rows)).toEqual([
      "Northwind Bedrock isn't served eu.opus55: its model agreement isn't accepted in this AWS account. So Do won't start.",
    ]);
  });

  it("calls out a served model the catalogue doesn't list with auto mode, off a hub only (AFK-1067)", () => {
    const account = { name: "Northwind Bedrock", provider: "bedrock" } as Account;
    // Bedrock serves Sonnet 4.6, which the CLI's catalogue doesn't list, so its row has no auto mode to read.
    const rows = withProvider(
      [
        { model: "default", usedBy: ["Do"], mapped: "eu.sonnet46", served: false, autoMode: null },
        { model: "haiku", usedBy: ["rest verdicts"], mapped: "eu.haiku45", served: false, autoMode: null },
      ],
      {
        served: new Map([
          ["eu.sonnet46", { served: true, reason: null, refusedCredential: false }],
          ["eu.haiku45", { served: true, reason: null, refusedCredential: false }],
        ]),
      },
    );
    expect(checkProblems(account, rows, false)).toEqual([
      "The CLI doesn't say eu.sonnet46 runs in auto mode, so Do would stop at their first turn here.",
    ]);
    expect(checkProblems(account, rows, true)).toEqual([]);
  });
});
