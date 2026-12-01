// AFK-11306: a pace a person decided goes as a Settings click op, worded
// from the product as it stands, on a product the filer's reach covers; its
// one call, Plan's own PUT, is held in settings-call.test.ts.

import { afterEach, describe, expect, it } from "vitest";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { afkReadsOf } from "@/lib/store/bound/reach";
import { setPace } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { readSettingsWrite, settingsWords, settingsWriteMade } from "./settings-click-op";
import { notePaceAcross, readPaceWrite } from "./settings-pace";
import { HELD_AT_ZERO } from "./pace-words";

let n = 0;
const platformSlug = process.env.AFK_HISTORY_PLATFORM;

afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

/** Acme with two products, Globex with one. */
async function aBoard() {
  n += 1;
  const acme = await createClient(`Acme pace ${n}`);
  const globex = await createClient(`Globex pace ${n}`);
  const mine = await createProduct(`Till ${n}`, { clientId: acme.id });
  const sibling = await createProduct(`Shop ${n}`, { clientId: acme.id });
  const theirs = await createProduct(`Ledger ${n}`, { clientId: globex.id });
  return { acme, globex, mine, sibling, theirs };
}

describe("a pace as a Settings click op (AFK-11306)", () => {
  it("says the pace before and after, from the product as it stands", async () => {
    const b = await aBoard();
    await setPace(b.mine.id, 150);
    const w = await readSettingsWrite({ write: "product_pace", pace: 0 }, b.mine.id);
    expect(w).toEqual({ write: "product_pace", productId: b.mine.id, usdPerDay: 0 });
    expect(await settingsWords(w, b.mine.id)).toEqual({
      effect: `${b.mine.name}'s pace is $0 a day from now on, not $150 a day. ${HELD_AT_ZERO}`,
      diffLabel: `${b.mine.name}'s pace`,
      rows: [
        { text: "$150 a day", change: "removed" },
        { text: "$0 a day", change: "added" },
      ],
      changes: `afk's ${b.mine.name} › Plan › Pace`,
      undo: `Set ${b.mine.name}'s pace back to $150 a day on its Plan`,
      step: "Press Approve on this click op: your browser makes the change on afk's Settings.",
    });
  });

  it("words a pace from none, back to none, one already held, and rounds to the cent as the route does", async () => {
    const b = await aBoard();
    const set = await readSettingsWrite({ write: "product_pace", pace: 12.345 }, b.mine.id);
    expect(set).toMatchObject({ usdPerDay: 12.35 });
    const from = await settingsWords(set, b.mine.id);
    expect([from.effect, from.rows, from.undo]).toEqual([
      `afk holds ${b.mine.name}'s new Dos to $12 a day from now on, not unpaced; Dos already running carry on.`,
      [{ text: "No pace", change: "removed" }, { text: "$12 a day", change: "added" }],
      `Set ${b.mine.name} to run unpaced again on its Plan`,
    ]);
    await setPace(b.mine.id, 0.5);
    const unpaced = await settingsWords(await readSettingsWrite({ write: "product_pace", pace: null }, b.mine.id), b.mine.id);
    expect(unpaced.effect).toBe(`${b.mine.name} runs unpaced from now on, not at $0.50 a day: afk holds none of its new Dos to a pace.`);
    const same = await settingsWords(await readSettingsWrite({ write: "product_pace", pace: 0.5 }, b.mine.id), b.mine.id);
    expect([same.effect, same.rows, same.undo]).toEqual([`Nothing changes: ${b.mine.name} already runs at $0.50 a day.`, [{ text: "$0.50 a day", change: "kept" }], "Nothing to undo"]);
  });

  it("is made only once the product holds the pace", async () => {
    const b = await aBoard();
    const w = await readSettingsWrite({ write: "product_pace", pace: 0 }, b.mine.id);
    expect(await settingsWriteMade(w)).toBe(false);
    await setPace(b.mine.id, 0);
    expect(await settingsWriteMade(w)).toBe(true);
    const none = await readSettingsWrite({ write: "product_pace", pace: null }, b.mine.id);
    expect(await settingsWriteMade(none)).toBe(false);
    await setPace(b.mine.id, null);
    expect(await settingsWriteMade(none)).toBe(true);
  });

  it("refuses a write with no pace and a pace below $0", async () => {
    const b = await aBoard();
    await expect(readSettingsWrite({ write: "product_pace" }, b.mine.id)).rejects.toThrow("as pace, or null");
    await expect(readSettingsWrite({ write: "product_pace", pace: -1 }, b.mine.id)).rejects.toThrow("at least 0");
  });

  it("paces a sibling by name, but not one the client keeps apart, nor another client's product", async () => {
    const b = await aBoard();
    expect(await readSettingsWrite({ write: "product_pace", pace: 5, product: b.sibling.name }, b.mine.id)).toEqual({ write: "product_pace", productId: b.sibling.id, usdPerDay: 5 });
    // Another client's product reads as one that isn't there, by name or id.
    await expect(readSettingsWrite({ write: "product_pace", pace: 5, product: b.theirs.name }, b.mine.id)).rejects.toThrow(`no product ${JSON.stringify(b.theirs.name)}`);
    await expect(readSettingsWrite({ write: "product_pace", pace: 5, product: b.theirs.id }, b.mine.id)).rejects.toThrow("no product");
    await updateClient(b.acme.id, { productsApart: true });
    await expect(readSettingsWrite({ write: "product_pace", pace: 5, product: b.sibling.name }, b.mine.id)).rejects.toThrow("no product");
  });

  it("from afk's own product paces another client's product, names that client, and logs it where that client sees it", async () => {
    const b = await aBoard();
    const afk = await createProduct(`Platform pace ${n}`, { clientId: (await createClient(`Platform client ${n}`)).id });
    process.env.AFK_HISTORY_PLATFORM = afk.slug;
    const w = await readPaceWrite({ pace: 0, product: b.theirs.name }, afk.id);
    expect(w).toEqual({ write: "product_pace", productId: b.theirs.id, usdPerDay: 0 });
    const words = await settingsWords(w, afk.id);
    expect([words.diffLabel, words.changes]).toEqual([`${b.theirs.name}'s pace, on ${b.globex.name}`, `afk's ${b.globex.name} › ${b.theirs.name} › Plan › Pace`]);
    const session = await createSession("product", afk.id, "afk's ops manager");
    await notePaceAcross(w, afk.id, session.id);
    expect((await afkReadsOf(b.globex.id)).map((r) => r.what)).toContain(`Filed a click op setting ${b.theirs.name}'s pace to $0 a day`);
    // A sibling's pace stays in the client: nothing is logged.
    const sibling = await readPaceWrite({ pace: 1, product: b.sibling.name }, b.mine.id);
    await notePaceAcross(sibling, b.mine.id, session.id);
    expect(await afkReadsOf(b.acme.id)).toEqual([]);
  });
});
