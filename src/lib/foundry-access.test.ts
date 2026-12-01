import { describe, expect, it } from "vitest";
import { deploymentServed } from "./foundry-access";
import { expectedUsageProvider } from "./account-token";

/* AFK-841: Foundry's own part of Check, against a stand-in resource. */
function foundry(status: number, body: unknown) {
  const seen: { url: string; init: RequestInit }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { seen, doFetch };
}

describe("Foundry's answer for a deployment", () => {
  it("calls the resource's Messages endpoint once, with the key as x-api-key", async () => {
    const { seen, doFetch } = foundry(200, { content: [] });
    expect(await deploymentServed({ apiKey: "k" }, "afk-claude", "claude-haiku-5-5", doFetch)).toEqual({
      served: true,
      reason: null,
      refusedCredential: false,
    });
    expect(seen[0].url).toBe("https://afk-claude.services.ai.azure.com/anthropic/v1/messages");
    expect((seen[0].init.headers as Record<string, string>)["x-api-key"]).toBe("k");
    expect(JSON.parse(seen[0].init.body as string)).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 1 });
  });

  it("names a deployment the resource doesn't have", async () => {
    const { doFetch } = foundry(404, { error: { code: "DeploymentNotFound", message: "The API deployment claude-fable-5-1 does not exist." } });
    expect(await deploymentServed({ apiKey: "k" }, "afk-claude", "claude-fable-5-1", doFetch)).toEqual({
      served: false,
      reason: "the resource afk-claude has no deployment named claude-fable-5-1",
      refusedCredential: false,
    });
  });

  it("reads a 401 as a refused key", async () => {
    const { doFetch } = foundry(401, { error: { code: "401", message: "Access denied due to invalid subscription key." } });
    expect(await deploymentServed({ apiKey: "bogus" }, "afk-claude", "claude-haiku-5-5", doFetch)).toMatchObject({
      served: false,
      refusedCredential: true,
    });
  });
});

describe("Where a turn must have run", () => {
  it("names each proved provider as modelUsage reports it, and leaves Agent Platform unchecked", () => {
    expect(expectedUsageProvider("subscription")).toBe("firstParty");
    expect(expectedUsageProvider("anthropic")).toBe("firstParty");
    expect(expectedUsageProvider("bedrock")).toBe("bedrock");
    expect(expectedUsageProvider("foundry")).toBe("foundry");
    expect(expectedUsageProvider("vertex")).toBeNull();
  });
});
