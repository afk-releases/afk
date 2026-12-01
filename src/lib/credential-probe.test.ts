import { describe, expect, it } from "vitest";
import { bedrockProbeModel, probeCredential, readAwsCredentials, redact, sigV4, type ProbeFetch } from "./credential-probe";

/**
 * A key's probe (AFK-920): one fixed call to the provider, its answer
 * sorted into refused (the key or its account) and cannot run (the probe's
 * own side), and the key in nothing it returns.
 */

const KEY = "sk-ant-api03-SECRETSECRETSECRET-abcdefgh";

function answering(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetcher: ProbeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return {
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    };
  };
  return { fetcher, calls };
}

describe("the Claude API's probe", () => {
  it("makes one one-token Messages call, and an answer is acceptance", async () => {
    const { fetcher, calls } = answering(200, { content: [] });
    expect(await probeCredential({ provider: "anthropic" }, `${KEY}\n`, fetcher)).toEqual({ accepted: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0].headers["x-api-key"]).toBe(KEY);
    expect(JSON.parse(calls[0].body)).toMatchObject({ model: "claude-haiku-4-5", max_tokens: 1 });
  });

  it("reads no credit, a bad key and a forbidden key as refusals, with the provider's reason", async () => {
    const credit = answering(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." },
    });
    expect(await probeCredential({ provider: "anthropic" }, KEY, credit.fetcher)).toEqual({
      accepted: false,
      reason: "Your credit balance is too low to access the Anthropic API.",
    });
    const bad = answering(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
    expect(await probeCredential({ provider: "anthropic" }, KEY, bad.fetcher)).toEqual({ accepted: false, reason: "invalid x-api-key" });
  });

  it("reads a retired model, a throttle, an overload and no network as a probe that cannot run", async () => {
    const gone = answering(404, { type: "error", error: { type: "not_found_error", message: "model: claude-haiku-4-5" } });
    expect(await probeCredential({ provider: "anthropic" }, KEY, gone.fetcher)).toHaveProperty("error");
    const busy = answering(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
    expect(await probeCredential({ provider: "anthropic" }, KEY, busy.fetcher)).toEqual({
      error: "Anthropic answered the probe with overloaded_error: Overloaded",
    });
    const offline: ProbeFetch = async () => {
      throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
    };
    expect(await probeCredential({ provider: "anthropic" }, KEY, offline)).toEqual({
      error: "Anthropic could not be reached (getaddrinfo ENOTFOUND api.anthropic.com)",
    });
    const unresolved: ProbeFetch = async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
    };
    expect(await probeCredential({ provider: "anthropic" }, KEY, unresolved)).toEqual({
      error: "Anthropic could not be reached (fetch failed: ENOTFOUND)",
    });
  });

  it("strips the key, and any run of it, from what the provider says", async () => {
    const echo = answering(401, {
      type: "error",
      error: { type: "authentication_error", message: `invalid key ${KEY} (ends …ECRET-abcdefgh)` },
    });
    const found = await probeCredential({ provider: "anthropic" }, KEY, echo.fetcher);
    expect(found).toHaveProperty("reason");
    const reason = (found as { reason: string }).reason;
    expect(reason).not.toContain(KEY);
    expect(reason).not.toContain("abcdefgh");
    expect(reason).toMatch(/^invalid key \[key\]/);
  });
});

describe("Bedrock's probes", () => {
  it("invokes Haiku 4.5 through the Region's inference profile, on a bearer key", async () => {
    const { fetcher, calls } = answering(200, { content: [] });
    expect(await probeCredential({ provider: "bedrock_api_key", region: "eu-north-1" }, "ABSKbearer-token-1234567", fetcher)).toEqual({
      accepted: true,
    });
    expect(calls[0].url).toBe(
      "https://bedrock-runtime.eu-north-1.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke",
    );
    expect(calls[0].headers.authorization).toBe("Bearer ABSKbearer-token-1234567");
    expect(JSON.parse(calls[0].body)).toMatchObject({ anthropic_version: "bedrock-2023-05-31", max_tokens: 1 });
    expect(bedrockProbeModel("us-east-1")).toMatch(/^us\./);
    expect(bedrockProbeModel("ap-southeast-2")).toMatch(/^global\./);
  });

  it("reads an SCP's or a model agreement's denial as a refusal, and an unoffered profile or a throttle as cannot run", async () => {
    const scp = answering(
      403,
      { Message: "User is not authorized to perform: bedrock:CallWithBearerToken with an explicit deny in a service control policy" },
      { "x-amzn-errortype": "AccessDeniedException:http://internal.amazon.com/coral/com.amazon.coral.service/" },
    );
    expect(await probeCredential({ provider: "bedrock_api_key", region: "eu-west-2" }, "ABSKbearer-token-1234567", scp.fetcher)).toEqual({
      accepted: false,
      reason:
        "AccessDeniedException: User is not authorized to perform: bedrock:CallWithBearerToken with an explicit deny in a service control policy",
    });
    const invalid = answering(400, { message: "The provided model identifier is invalid." }, { "x-amzn-errortype": "ValidationException" });
    expect(await probeCredential({ provider: "bedrock_api_key", region: "sa-east-1" }, "ABSKbearer-token-1234567", invalid.fetcher)).toEqual({
      error: "AWS answered the probe with ValidationException: The provided model identifier is invalid.",
    });
    const throttled = answering(429, { message: "Too many requests" }, { "x-amzn-errortype": "ThrottlingException" });
    expect(await probeCredential({ provider: "bedrock_api_key", region: "eu-north-1" }, "ABSKbearer-token-1234567", throttled.fetcher)).toHaveProperty(
      "error",
    );
  });

  it("signs IAM credentials with SigV4, the session token included, and keeps every part of them out of the reason", async () => {
    const creds = JSON.stringify({
      Credentials: { AccessKeyId: "AKIAPROBEEXAMPLE0001", SecretAccessKey: "secret/EXAMPLE+key/0123456789abcdef", SessionToken: "FwoGZXIvYXdzEXAMPLETOKEN" },
    });
    const { fetcher, calls } = answering(
      403,
      { message: "The security token included in the request is invalid: AKIAPROBEEXAMPLE0001" },
      { "x-amzn-errortype": "UnrecognizedClientException" },
    );
    const found = await probeCredential({ provider: "aws_iam", region: "eu-north-1" }, creds, fetcher, new Date("2026-10-14T10:00:00Z"));
    expect(found).toEqual({ accepted: false, reason: "UnrecognizedClientException: The security token included in the request is invalid: [key]" });
    const auth = calls[0].headers.authorization;
    expect(auth).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAPROBEEXAMPLE0001\/20261014\/eu-north-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    expect(calls[0].headers["x-amz-security-token"]).toBe("FwoGZXIvYXdzEXAMPLETOKEN");
    expect(calls[0].headers["x-amz-date"]).toBe("20261014T100000Z");
  });

  it("refuses a saved value that is not AWS credentials, without calling AWS", async () => {
    const { fetcher, calls } = answering(200, {});
    expect(await probeCredential({ provider: "aws_iam", region: "eu-north-1" }, "not json", fetcher)).toMatchObject({ accepted: false });
    expect(calls).toHaveLength(0);
    expect(readAwsCredentials('{"AccessKeyId":"AKIA1","SecretAccessKey":"s"}')).toEqual({ accessKeyId: "AKIA1", secretAccessKey: "s" });
  });
});

describe("SigV4", () => {
  it("signs a fixed request the same every time, and leaves host to fetch", () => {
    // AWS accepting the signature is proved against Bedrock itself (AFK-920's
    // live check); here, that it is deterministic and well-formed.
    const a = sigV4({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "bedrock",
      host: "bedrock-runtime.us-east-1.amazonaws.com",
      path: "/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke",
      body: "{}",
      now: new Date("2015-08-30T12:36:00Z"),
    });
    const b = sigV4({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "bedrock",
      host: "bedrock-runtime.us-east-1.amazonaws.com",
      path: "/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke",
      body: "{}",
      now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(a).toEqual(b);
    expect(a["x-amz-date"]).toBe("20150830T123600Z");
    expect(a).not.toHaveProperty("host");
  });
});

describe("redact", () => {
  it("leaves words alone where no key is in them, and cuts a long answer", () => {
    expect(redact("Credit balance is too low", ["sk-ant-unrelated-0000"])).toBe("Credit balance is too low");
    expect(redact("x".repeat(400), [])).toHaveLength(298);
  });
});
