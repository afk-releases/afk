import { describe, expect, it } from "vitest";
import { claimRoleWords, deleteRoleWords, roleWordsDue, saveRoleWords, unclaimRoleWords, untoldDoMessageSenders } from "@/lib/store/bound/do-messages";
import { createProduct, setProductRole, setProductStatus } from "@/lib/store/bound/products";
import { tellRole } from "@/lib/role-words";
import { platformText } from "@/lib/platform-text";

/**
 * AFK-2070: words owed to a product's role are kept in `do_messages` until
 * the role is told or woken with them — claimed once as they are said, put
 * back where they never arrive, and replaced, never doubled, when the same
 * key is said again.
 */

const far = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const long = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

async function owed(key = "ask_sent_back:FIX-1") {
  const product = await createProduct(`Owed words ${Math.random().toString(36).slice(2)}`);
  const words = await saveRoleWords({
    productId: product.id,
    job: "ops_manager",
    key,
    message: "The user sent back FIX-1.",
    event: { type: "ask_sent_back", payload: { todo: "FIX-1" } },
    wakeLabel: "Ask sent back",
  });
  const due = async () => (await roleWordsDue(far(), long())).filter((w) => w.productId === product.id);
  return { product, words, due };
}

describe("words owed to a role", () => {
  it("claims them once, puts them back, and forgets them once settled", async () => {
    const { words, due } = await owed();
    expect((await due()).map((w) => w.key)).toEqual(["ask_sent_back:FIX-1"]);

    const claimed = await claimRoleWords(words.id, long());
    expect(claimed?.message).toBe("The user sent back FIX-1.");
    expect(await claimRoleWords(words.id, long())).toBeNull();
    expect(await due()).toEqual([]);

    await unclaimRoleWords(words.id, claimed!.savedAt);
    expect(await due()).toHaveLength(1);

    const again = await claimRoleWords(words.id, long());
    await deleteRoleWords(words.id, again!.savedAt);
    expect(await due()).toEqual([]);
  });

  it("takes over a claim nobody settled", async () => {
    const { words } = await owed();
    expect(await claimRoleWords(words.id, long())).not.toBeNull();
    expect(await claimRoleWords(words.id, far())).not.toBeNull();
  });

  it("replaces what one key owed, so a claim on the old words settles nothing", async () => {
    const { product, words, due } = await owed();
    const claimed = await claimRoleWords(words.id, long());
    await new Promise((r) => setTimeout(r, 5));
    const replaced = await saveRoleWords({
      productId: product.id,
      job: "ops_manager",
      key: "ask_sent_back:FIX-1",
      message: "The user sent back FIX-1 again.",
      event: { type: "ask_sent_back", payload: { todo: "FIX-1" } },
      wakeLabel: "Ask sent back",
    });
    expect(replaced.id).toBe(words.id);
    expect(replaced.toldAt).toBeNull();
    await deleteRoleWords(words.id, claimed!.savedAt);
    expect((await due()).map((w) => w.message)).toEqual(["The user sent back FIX-1 again."]);
  });

  it("never shows as a parked Do's message", async () => {
    await owed();
    expect((await untoldDoMessageSenders(["nothing"])).size).toBe(0);
  });

  it("drops words for a role on an archived product rather than owing them every minute (AFK-10741)", async () => {
    const product = await createProduct(`Owed words ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "architect", true);
    await setProductStatus(product.id, "archived");
    const r = await tellRole(
      { productId: product.id, job: "architect" },
      "architect_kickoff",
      { message: platformText("Draw the product as it stands."), event: { type: "architect_kickoff", payload: {} } },
      { wakeLabel: "Drawing the product as it stands" },
    );
    expect(r).toEqual({ refused: "product-off" });
    expect((await roleWordsDue(far(), long())).filter((w) => w.productId === product.id)).toEqual([]);
  });
});
