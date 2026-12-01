import { afterEach, describe, expect, it, vi } from "vitest";
import { publishDesign } from "@/lib/store/bound/designs";
import { roleWordsDue } from "@/lib/store/bound/do-messages";
import { createProduct } from "@/lib/store/bound/products";
import { createProposal } from "@/lib/store/bound/proposals";
import { answerProposalAsPerson, messageProposalAsPerson } from "@/lib/proposals";
import { roleWakes } from "@/lib/role-wakes";
import { ROLE_WORDS_SETTLE_MS, sweepRoleWords } from "@/lib/role-words";

/**
 * A proposal's answer or box message reaches its sender once (AFK-8419):
 * saved as words the sender's role owes inside the press, said after the
 * reply, and said again by the owed words sweep wherever that tell is
 * refused, throws or never runs. Nothing is live here, so every tell is a
 * wake, and `wakeRole` stands in for the start.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

type Wake = "ok" | "refused" | "throws";

/** The wakes a product's tells asked for, each answered as `next` says at the time. */
function wakes(productId: string) {
  const asked: string[] = [];
  const state = { next: "ok" as Wake };
  vi.spyOn(roleWakes, "wakeRole").mockImplementation(async (owner, _job, opts) => {
    if (owner.id !== productId) return { ok: false, reason: "paused" };
    asked.push(String(opts.task));
    if (state.next === "throws") throw new Error("the product manager could not be started");
    if (state.next === "refused") return { ok: false, reason: "paused" };
    return { ok: true, sessionId: `woken-${asked.length}` };
  });
  return { asked, state };
}

async function proposal(product?: { id: string }) {
  const p0 = product ?? (await createProduct(`tells-${Math.random().toString(36).slice(2, 8)}`));
  const title = `Account ${Math.random().toString(36).slice(2, 6)}`;
  const { design } = await publishDesign({
    owner: { productId: p0.id },
    manifest: { title, boards: [{ file: "a.html", title: "A", frame: "desk", w: 1440, h: 900 }], notes: [] },
    files: [],
    note: "v1",
    sessionId: null,
  });
  const p = await createProposal({ productId: p0.id, title, line: "A venue sees what it pays", points: [], designId: design.id, version: 1, sessionId: null });
  return { product: p0, p };
}

const far = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const owed = async (productId: string) => (await roleWordsDue(far(), far())).filter((w) => w.productId === productId).map((w) => w.key);
/** A sweep tick once the press's own say has had its time. */
const sweep = () => sweepRoleWords(Date.now() + ROLE_WORDS_SETTLE_MS + 1);

describe("Proof session's answer and message on a proposal (AFK-9887)", () => {
  it("are told to the product manager as Proof session's, never the user's, and carry the ref on the record alone", async () => {
    const { product, p } = await proposal();
    const { asked } = wakes(product.id);
    const r = await messageProposalAsPerson(product.id, p.id, "Show the till too", null, "AFK-4242");
    await r.tell();
    const a = await answerProposalAsPerson(product.id, p.id, "redirected", "Put the till first", null, "AFK-4242");
    await a.tell();
    expect(asked).toHaveLength(2);
    for (const said of asked) {
      expect(said).toContain("Proof session, the fixture identity a proof's steps answer as on this staging board (no person, and not the user),");
      expect(said).toContain("authorise nothing beyond this board's own records");
      expect(said).not.toContain("The user ");
      expect(said).not.toContain("AFK-4242");
    }
    expect(asked[1]).toContain('redirected proposal');
    expect(asked[1]).toContain('It said: "Put the till first"');
  });
});

describe("a proposal's answer reaches its sender once", () => {
  for (const how of ["refused", "throws"] as const) {
    it(`where its tell is ${how === "refused" ? "refused" : "thrown"}, the next sweep tells it once`, async () => {
      const { product, p } = await proposal();
      const { asked, state } = wakes(product.id);
      state.next = how;
      const r = await answerProposalAsPerson(product.id, p.id, "redirected", "Show the card too", null);
      expect(r.ok).toBe(true);
      await r.tell();
      expect(asked).toHaveLength(1);
      expect(await owed(product.id)).toEqual([`proposal_answered:${p.id}:v1`]);

      state.next = "ok";
      await sweep();
      expect(asked).toHaveLength(2);
      expect(asked[1]).toContain(`id ${p.id}`);
      expect(asked[1]).toContain('"Show the card too"');
      expect(await owed(product.id)).toEqual([]);
      await sweep();
      expect(asked).toHaveLength(2);
    });
  }

  it("where its tell never runs, as when the server stops after the reply, the next sweep tells it once", async () => {
    const { product, p } = await proposal();
    const { asked } = wakes(product.id);
    const r = await answerProposalAsPerson(product.id, p.id, "rejected", null, null);
    expect(await owed(product.id)).toEqual([`proposal_answered:${p.id}:v1`]);
    await sweep();
    expect(asked).toHaveLength(1);
    expect(await owed(product.id)).toEqual([]);
    // The press's own tell, were it to run late, finds nothing owed.
    await r.tell();
    await sweep();
    expect(asked).toHaveLength(1);
  });

  it("once told, owes nothing, and no sweep tells it again", async () => {
    const { product, p } = await proposal();
    const { asked } = wakes(product.id);
    const r = await answerProposalAsPerson(product.id, p.id, "accepted", null, null);
    await r.tell();
    expect(asked).toHaveLength(1);
    expect(await owed(product.id)).toEqual([]);
    await sweep();
    expect(asked).toHaveLength(1);
  });

  it("is told once where the press's tell and a sweep say it at once", async () => {
    const { product, p } = await proposal();
    const { asked } = wakes(product.id);
    const r = await answerProposalAsPerson(product.id, p.id, "accepted", null, null);
    await Promise.all([r.tell(), sweep(), sweep()]);
    expect(asked).toHaveLength(1);
    expect(await owed(product.id)).toEqual([]);
  });

  it("tells two answers pressed at once each once", async () => {
    const { product, p: a } = await proposal();
    const { p: b } = await proposal(product);
    const { asked } = wakes(product.id);
    const [ra, rb] = await Promise.all([
      answerProposalAsPerson(product.id, a.id, "accepted", null, null),
      answerProposalAsPerson(product.id, b.id, "rejected", "Not this year", null),
    ]);
    expect((await owed(product.id)).sort()).toEqual([`proposal_answered:${a.id}:v1`, `proposal_answered:${b.id}:v1`].sort());
    await Promise.all([ra.tell(), rb.tell(), sweep()]);
    expect(asked).toHaveLength(2);
    expect(asked.filter((t) => t.includes(`id ${a.id}`))).toHaveLength(1);
    expect(asked.filter((t) => t.includes(`id ${b.id}`))).toHaveLength(1);
    expect(await owed(product.id)).toEqual([]);
  });
});

describe("a message from a proposal's box reaches its sender once", () => {
  it("is owed under its own key until told, and a refused tell is said again by the sweep", async () => {
    const { product, p } = await proposal();
    const { asked, state } = wakes(product.id);
    state.next = "refused";
    const first = await messageProposalAsPerson(product.id, p.id, "Why the card?", null);
    const second = await messageProposalAsPerson(product.id, p.id, "And the till?", null);
    await Promise.all([first.tell(), second.tell()]);
    expect(asked).toHaveLength(2);
    const ids = first.ok ? first.proposal.messages.map((m) => m.id) : [];
    expect(ids).toHaveLength(1);
    const keys = await owed(product.id);
    expect(keys).toHaveLength(2);
    expect(keys).toContain(`proposal_message:${ids[0]}`);

    state.next = "ok";
    await sweep();
    expect(asked).toHaveLength(4);
    expect(asked.slice(2).filter((t) => t.includes('"Why the card?"'))).toHaveLength(1);
    expect(asked.slice(2).filter((t) => t.includes('"And the till?"'))).toHaveLength(1);
    expect(await owed(product.id)).toEqual([]);
    await sweep();
    expect(asked).toHaveLength(4);
  });
});
