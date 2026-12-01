import { describe, expect, it } from "vitest";
import { claimUntoldAmendments, getAmendment, pendingAmendmentFor } from "@/lib/store/bound/amendments";
import { connection } from "@/lib/store/bound/connection";
import { createDoc, getDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { STALE_EDIT_NOTE } from "@/lib/store/amendments";
import { settlePendingAmendment } from "@/lib/amendments";
import { readInbox } from "@/lib/inbox";
import { amendmentSettled } from "@/lib/inbox/amendments";
import { GET as detailRoute } from "@/app/api/products/[id]/amendments/[amendmentId]/route";
import "@/lib/session-manager"; // hands the launch specs and their hooks their manager (AFK-5218)
import { roleDocsTools } from "./docs";
import { signedDocAmendmentTools } from "./signed-amendments";

/*
 * AFK-10265: an Accept that writes a signed document settles, in the same
 * transaction, every other edit of it still waiting on an open trust todo
 * that no longer applies to the text as written, as not written, so its role
 * hears it at once rather than at a person's Accept that writes nothing.
 */

const ARCHITECTURE = [
  "## Deployment view",
  "",
  "| Pool | Runs |",
  "| --- | --- |",
  "| celldev_checkpool | the lander's checks |",
  "| celldev_sessions | sessions |",
  "",
].join("\n");
const LAURENCE = { id: "person-1", name: "Laurence" };

/** A product whose Architecture is accepted, with its architect's file_trust. */
async function architectBoard() {
  const product = await createProduct(`Stale ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "architect", true);
  const session = await createSession("product", product.id, "Architect", "architect");
  const doc = await createDoc({ productId: product.id, roleJob: "architect" }, "Architecture", ARCHITECTURE);
  await setDocAccepted(doc.id, true);
  const tools = signedDocAmendmentTools(product.id, session.id, "architect", "a change of shape");
  const file = async (title: string, oldString: string, newString: string) => {
    const filed = JSON.parse((await tools.find((t) => t.name === "file_trust")!.run({ title, body: "why", old_string: oldString, new_string: newString } as never)) as string);
    const trust = (await getTodo(filed.ref))!;
    return { trust, amendment: (await pendingAmendmentFor(trust.id))! };
  };
  return { product, session, doc, file };
}

const detail = async (productId: string, amendmentId: string) =>
  (await (await detailRoute(new Request(`http://x/api/products/${productId}/amendments/${amendmentId}`), { params: Promise.resolve({ id: productId, amendmentId }) })).json()) as {
    views?: unknown;
    stale?: string;
  };

describe("an Accept settles the edits it left stale (AFK-10265)", () => {
  it("settles a waiting edit of the row it rewrote as not written, with why, and leaves one that still applies waiting (criteria 1, 2, 6)", async () => {
    const { product, doc, file } = await architectBoard();
    const first = await file("The check pool runs Verifies too", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | the lander's checks and Verifies |");
    const second = await file("The check pool is arm64", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | the lander's checks, on arm64 |");
    const apart = await file("Sessions run on the workshop pool", "| celldev_sessions | sessions |", "| celldev_sessions | sessions, on the workshop pool |");
    // Both drafted against the same text, both drawn as views while they wait.
    expect((await detail(product.id, second.amendment.id)).views).toBeTruthy();

    expect(await settlePendingAmendment(first.amendment.id, "accepted", null, LAURENCE)).toMatchObject({ outcome: "accepted" });
    expect((await getDoc(doc.id))!.content).toContain("the lander's checks and Verifies");

    const stale = (await getAmendment(second.amendment.id))!;
    expect(stale).toMatchObject({ outcome: "refused", answeredBy: null });
    expect(stale.note).toMatch(new RegExp(`^${STALE_EDIT_NOTE}: the amendment does not apply to the Architecture as it stands: old_string not found`));
    // It leaves the Inbox at once, and an Accept now settles nothing.
    const inbox = await readInbox();
    expect(inbox.items.some((i) => i.key === `amendment:${second.amendment.id}`)).toBe(false);
    expect(await settlePendingAmendment(second.amendment.id, "accepted", null, LAURENCE)).toBeNull();
    // Its trust todo's page says it was not written, naming the Architecture.
    expect(amendmentSettled(stale.outcome, stale.answeredAt, null, "Architecture")).toMatchObject({ how: "Not written", then: ": the Architecture had moved since it was drafted" });

    // The edit of another row still applies: it waits unchanged, drawn as views.
    expect(await getAmendment(apart.amendment.id)).toMatchObject({ outcome: null, oldString: apart.amendment.oldString, newString: apart.amendment.newString });
    expect(inbox.items.some((i) => i.key === `amendment:${apart.amendment.id}`)).toBe(true);
    expect(await detail(product.id, apart.amendment.id)).toMatchObject({ views: expect.anything() });
  });

  it("tells the architect of it in the same tell as the Accept's answer (criterion 5)", async () => {
    const { product, file } = await architectBoard();
    const first = await file("Verifies", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | Verifies |");
    const second = await file("arm64", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | arm64 |");
    await settlePendingAmendment(first.amendment.id, "accepted", null, LAURENCE);
    const told = await claimUntoldAmendments(product.id, "architect");
    expect(told.map((a) => [a.id, a.outcome])).toEqual(expect.arrayContaining([[first.amendment.id, "accepted"], [second.amendment.id, "refused"]]));
  });

  it("never settles an edit waiting on a closed trust todo, and nobody is told of it (criterion 4)", async () => {
    const { product, file } = await architectBoard();
    const first = await file("Verifies", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | Verifies |");
    const left = await file("arm64", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | arm64 |");
    // As the twelve closed since early November stand: the todo closed and its amendment left waiting.
    await connection.db.prepare("UPDATE todos SET state = 'closed', outcome = 'done', closed_at = now() WHERE id = ?").run(left.trust.id);
    await settlePendingAmendment(first.amendment.id, "accepted", null, LAURENCE);
    expect(await getAmendment(left.amendment.id)).toMatchObject({ outcome: null });
    expect((await claimUntoldAmendments(product.id, "architect")).map((a) => a.id)).toEqual([first.amendment.id]);
  });

  it("settles them when a person lets a session's write of the document through (criterion 3)", async () => {
    const { product, session, doc, file } = await architectBoard();
    const waiting = await file("arm64", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | arm64 |");
    const docs = roleDocsTools({ productId: product.id, roleJob: "architect" }, session.id, async () => ({ approved: true, by: LAURENCE }));
    await docs.find((t) => t.name === "edit_doc")!.run({ doc_id: doc.id, old_string: "the lander's checks", new_string: "checks" } as never);
    expect(await getAmendment(waiting.amendment.id)).toMatchObject({ outcome: "refused", note: expect.stringContaining(STALE_EDIT_NOTE) });
  });

  it("says why a waiting Architecture change no longer applies where a write outside the four left it stale (criterion 7)", async () => {
    const { product, doc, file } = await architectBoard();
    const waiting = await file("arm64", "| celldev_checkpool | the lander's checks |", "| celldev_checkpool | arm64 |");
    // The store's own write, which settles nothing by itself: as a seed or a write from outside the tools would.
    await connection.db.prepare("UPDATE documents SET content = ? WHERE id = ?").run(ARCHITECTURE.replace("the lander's checks", "checks"), doc.id);
    const read = await detail(product.id, waiting.amendment.id);
    expect(read.views).toBeUndefined();
    expect(read.stale).toMatch(/does not apply to the Architecture as it stands/);
  });
});
