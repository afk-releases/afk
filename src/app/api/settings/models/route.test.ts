import { describe, expect, it } from "vitest";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { GET, PATCH } from "./route";
import { SIGHT_HEADER } from "@/lib/access";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";
import { listSettingWrites } from "@/lib/store/bound/people";
import { rememberModels } from "@/lib/model-catalogue";
import { readPools } from "@/lib/pool-read";
import { createAccount } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct } from "@/lib/store/bound/products";

/*
 * AFK-12362: at a level whose account isn't All clients' account, the Models
 * card's options say what a pick runs on the level's account, never what All
 * clients' catalogue says of it, such as the scripted CLI's words on a
 * fixture board.
 */
const SCRIPTED_WORDS = "afk's scripted CLI: no model is called";
const SCRIPTED = ["default", "haiku", "sonnet", "opus"].map((value) => ({ value, displayName: value, description: SCRIPTED_WORDS }) as ModelInfo);
const KIRO_MAP = { "claude-opus-5-5": "claude-opus-5.5", "claude-sonnet-5-5": "claude-sonnet-5.5", "claude-haiku-5-5": "claude-haiku-5.5" };

type Answer = { models: ModelInfo[]; offered: string[] | null };

async function look(query = ""): Promise<Answer> {
  const res = await GET(new Request(`http://x/api/settings/models${query}`));
  expect(res.status).toBe(200);
  return res.json();
}

/** A product whose pool is one account, under All clients' pool led by a scripted account holding the scripted CLI's catalogue. */
async function onScriptedBoard(test: (productOn: (account: { id: string }) => Promise<string>) => Promise<void>) {
  const n = Math.random().toString(36).slice(2);
  const before = (await readPools()).poolOf({ kind: "all" }).members.map((m) => ({ accountId: m.account.id }));
  const scripted = await createAccount(`Scripted ${n}`, `/nonexistent/scripted-${n}`, { provider: "scripted" });
  rememberModels(scripted.id, SCRIPTED);
  await setPool({ kind: "all" }, [{ accountId: scripted.id }]);
  try {
    await test(async (account) => {
      const client = await createClient(`Models ${n} ${Math.random()}`);
      const product = await createProduct(`models-${n}-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
      await setPool({ kind: "product", id: product.id }, [{ accountId: account.id }]);
      return product.id;
    });
  } finally {
    await setPool({ kind: "all" }, before);
  }
}

describe("the Models card's options at a level on another account (AFK-12362)", () => {
  it("say the ID a Kiro seat runs each alias as, never the scripted CLI's words", async () => {
    await onScriptedBoard(async (productOn) => {
      const n = Math.random();
      const seat = await createAccount(`Seat ${n}`, `/tokens/seat-${n}.token`, { provider: "kiro", providerSettings: { region: "eu-central-1" }, modelMap: KIRO_MAP });
      const { models } = await look(`?product=${await productOn(seat)}`);
      expect(models.map((m) => m.value)).toEqual(["default", "haiku", "sonnet", "opus"]);
      expect(models.map((m) => m.displayName)).toEqual(["default", "haiku", "sonnet", "opus"]);
      expect(models.find((m) => m.value === "opus")?.description).toBe(`Runs as claude-opus-5.5 on Seat ${n}`);
      expect(models.find((m) => m.value === "default")?.description).toBe(`Runs as claude-sonnet-5.5 on Seat ${n}`);
      expect(models.some((m) => m.description.includes(SCRIPTED_WORDS))).toBe(false);
    });
  });

  it("give an Anthropic key's own catalogue entry where a session on it reported one, and otherwise the alias alone", async () => {
    await onScriptedBoard(async (productOn) => {
      const n = Math.random();
      const reported = await createAccount(`Key ${n}`, `/tokens/key-${n}.token`, { provider: "anthropic" });
      rememberModels(reported.id, [{ value: "opus", displayName: "Opus", description: "Opus 5.5 · the most capable" } as ModelInfo]);
      const fresh = await createAccount(`Fresh key ${n}`, `/tokens/fresh-${n}.token`, { provider: "anthropic" });

      const known = await look(`?product=${await productOn(reported)}`);
      expect(known.models.find((m) => m.value === "opus")).toMatchObject({ displayName: "opus", description: "Opus 5.5 · the most capable" });
      expect(known.models.find((m) => m.value === "sonnet")).toMatchObject({ displayName: "sonnet", description: "" });

      const unknown = await look(`?product=${await productOn(fresh)}`);
      expect(unknown.models.map((m) => [m.displayName, m.description])).toEqual([["default", ""], ["haiku", ""], ["sonnet", ""], ["opus", ""]]);
    });
  });

  it("leave All clients' own level, read after a level's, with its catalogue's words", async () => {
    await onScriptedBoard(async (productOn) => {
      const n = Math.random();
      const seat = await createAccount(`Seat ${n}`, `/tokens/seat-${n}.token`, { provider: "kiro", providerSettings: { region: "eu-central-1" }, modelMap: KIRO_MAP });
      await look(`?product=${await productOn(seat)}`);
      const all = await look();
      expect(all.offered).toBeNull();
      expect(all.models).toEqual(SCRIPTED);
    });
  });
});

/** Proof session, a proof's steps on staging's fixture board (AFK-13307): a fixture product's dials alone. */
describe("PATCH /api/settings/models as Proof session (AFK-13307)", () => {
  it("sets a product's dial, recording the leasing session, and refuses a client's", async () => {
    await onScriptedBoard(async (productOn) => {
      const n = Math.random();
      const account = await createAccount(`Proof ${n}`, `/nonexistent/proof-${n}`, { provider: "scripted" });
      const product = await productOn(account);
      const client = await createClient(`Proof models ${n}`);
      const headers = { [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: { [client.id]: "admin" }, products: { [product]: "admin" } }), [PRESSED_BY_HEADER]: "AFK-9601" };
      const patch = (body: object) => PATCH(new Request("http://x/api/settings/models", { method: "PATCH", headers, body: JSON.stringify(body) }));
      expect((await patch({ job: "do", effort: "high", product })).status).toBe(200);
      const write = (await listSettingWrites(50)).find((w) => w.what === "settings.models" && w.scope === `product:${product}`);
      expect(write?.value).toEqual({ job: "do", effort: "high", pressedBy: "AFK-9601" });
      const refused = await patch({ job: "do", effort: "high", client: client.id });
      expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, "afk refused this request: Proof session sets a fixture product's models alone, never a client's or All clients'."]);
    });
  });
});
