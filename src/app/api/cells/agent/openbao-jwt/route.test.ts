import { describe, expect, it, vi } from "vitest";

/**
 * Which JWTs a cell may ask for (AFK-1000): its gateway's reader, never the
 * writer, which only afk's server mints for itself (`gateway/writer.ts`).
 * Ops policy's "written only by afk's server" rests on this refusal.
 */

const minted: string[] = [];
vi.mock("@/lib/cells/coordinator", () => ({
  openBaoJwt: async (_cell: string, _client: string, purpose: string, env?: { product: string; environment: string }) => {
    minted.push(env ? `${purpose}:${env.product}:${env.environment}` : purpose);
    return { jwt: "j", expiresAt: "t" };
  },
}));
vi.mock("@/lib/cells/http", async () => {
  const { NextResponse } = await import("next/server");
  return {
    agentCell: async () => ({ cellId: "cell-1" }),
    body: async (req: Request) => req.json(),
    refused: (status: number, error: string) => NextResponse.json({ error }, { status }),
  };
});

const { POST } = await import("./route");
const ask = (purpose: string, more: Record<string, unknown> = {}) =>
  POST(new Request("http://hub/api/cells/agent/openbao-jwt", { method: "POST", body: JSON.stringify({ clientId: "c1", purpose, ...more }) }));

describe("a cell's OpenBao JWTs", () => {
  it("are minted for its External Secrets, deliveries and gateway, and never as the gateway's writer", async () => {
    for (const purpose of ["eso", "delivery", "gateway"]) expect((await ask(purpose)).status).toBe(200);
    expect((await ask("gateway-writer")).status).toBe(400);
    expect(minted).toEqual(["eso", "delivery", "gateway"]);
  });

  it("name an environment only on an eso JWT, and only a well-formed one (AFK-2529)", async () => {
    minted.length = 0;
    expect((await ask("eso", { product: "shop", environment: "do-afk-2529" })).status).toBe(200);
    expect((await ask("eso", { product: "shop", environment: "integration" })).status).toBe(200);
    expect((await ask("delivery", { product: "shop", environment: "integration" })).status).toBe(400);
    expect((await ask("eso", { product: "shop" })).status).toBe(400);
    expect((await ask("eso", { product: "../other", environment: "integration" })).status).toBe(400);
    expect((await ask("eso", { product: "shop", environment: "prd" })).status).toBe(400);
    expect(minted).toEqual(["eso:shop:do-afk-2529", "eso:shop:integration"]);
  });
});
