import { afterEach, describe, expect, it, vi } from "vitest";
import { draftAmendment, settleAmendment } from "@/lib/store/bound/amendments";
import { connection } from "@/lib/store/bound/connection";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { readInbox } from "@/lib/inbox";
import { isUnread } from "@/lib/inbox-unread";
import { PERSON_HEADER } from "@/lib/sign-in";
import { SIGHT_HEADER } from "@/lib/sight-header";
import type { Sight } from "@/lib/sight";
import { POST as opened } from "@/app/api/inbox/opened/route";

/*
 * AFK-14600: a person who may answer a waiting amendment opening its Inbox
 * item stamps every waiting member of its set opened, by them, once.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A product with an accepted Ops policy, and a waiting amendment on a trust todo of its own. */
async function board() {
  const product = await createProduct(`Opened ${Math.random().toString(36).slice(2)}`);
  const ops = await createSession("product", product.id, "Readiness", "ops_manager");
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "## Allowed\n\nOn stg: kubectl logs and get.\n\nOn prd: nothing.\n");
  await setDocAccepted(policy.id, true);
  const amend = async (title: string, oldString: string, newString: string, withTrusts: string[] = []) => {
    const trust = await createTodo(product.id, title, BY_HUMAN, "The Do needs it.");
    return await draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: ops.id, oldString, newString, replaceAll: false, with: withTrusts });
  };
  const first = await amend("Read events on stg", "kubectl logs and get.", "kubectl logs, get and events.");
  return { product, first, amend };
}

/** The Inbox pane's open of an item, as a person holding this role on the product, on a hub where `hub`. */
async function open(key: string, as: { person: string | null; productId: string; role: Sight["products"][string] | null }) {
  const headers: Record<string, string> = {};
  if (as.person) headers[PERSON_HEADER] = `person:${as.person}`;
  headers[SIGHT_HEADER] = JSON.stringify({ all: null, clients: {}, products: as.role ? { [as.productId]: as.role } : {} });
  const res = await opened(new Request("http://x/api/inbox/opened", { method: "POST", headers, body: JSON.stringify({ key }) }));
  expect(res.status).toBe(200);
}

/** What the store holds of each amendment's first open. */
async function opens(ids: string[]): Promise<Record<string, { at: string; by: string | null } | null>> {
  const rows = (await connection.db
    .prepare("SELECT id, opened_at, opened_by_person_id FROM policy_amendments WHERE id IN (SELECT value FROM json_array_elements_text(?::json) AS value)")
    .all(JSON.stringify(ids))) as { id: string; opened_at: string | Date | null; opened_by_person_id: string | null }[];
  return Object.fromEntries(rows.map((r) => [r.id, r.opened_at ? { at: new Date(r.opened_at).toISOString(), by: r.opened_by_person_id } : null]));
}

describe("POST /api/inbox/opened on an amendment's item (AFK-14600)", () => {
  it("stamps every waiting member of its set opened by the Admin who opened it, and a later open by anyone else changes nothing", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { product, first, amend } = await board();
    const trustOfFirst = (await connection.db.prepare("SELECT trust_todo_id FROM policy_amendments WHERE id = ?").get(first.id)) as { trust_todo_id: string };
    const second = await amend("Nothing on prd stays nothing", "On prd: nothing.", "On prd: nothing, still.", [trustOfFirst.trust_todo_id]);
    const key = (await readInbox()).items.find((i) => i.amendment?.set?.some((m) => m.id === second.id))!.key;

    await open(key, { person: "tom", productId: product.id, role: "admin" });
    const once = await opens([first.id, second.id]);
    expect(once[first.id]).toMatchObject({ by: "tom" });
    expect(once[second.id]).toMatchObject({ by: "tom" });
    // The read mark is written as before.
    expect((await connection.db.prepare("SELECT opened_at FROM inbox_reads WHERE key = ? AND person_id = ?").get(key, "tom")) ?? null).not.toBeNull();

    await open(key, { person: "jo", productId: product.id, role: "admin" });
    expect(await opens([first.id, second.id])).toEqual(once);
  });

  it("stamps a member that joins the set later on the next open, which its item reads unread for, and leaves the earlier stamp as it was", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { product, first, amend } = await board();
    const key = `amendment:${first.id}`;
    await open(key, { person: "tom", productId: product.id, role: "admin" });
    const before = (await opens([first.id]))[first.id]!;

    const trustOfFirst = (await connection.db.prepare("SELECT trust_todo_id FROM policy_amendments WHERE id = ?").get(first.id)) as { trust_todo_id: string };
    const joiner = await amend("Nothing on prd stays nothing", "On prd: nothing.", "On prd: nothing, still.", [trustOfFirst.trust_todo_id]);
    const item = (await readInbox()).items.find((i) => i.key === key)!;
    expect(item.amendment?.set?.map((m) => m.id)).toEqual([first.id, joiner.id]);
    // The joiner moves the item's time past the open, so the pane posts the open again.
    expect(isUnread(item, { openedAt: before.at })).toBe(true);

    await open(key, { person: "jo", productId: product.id, role: "admin" });
    const after = await opens([first.id, joiner.id]);
    expect(after[first.id]).toEqual(before);
    expect(after[joiner.id]).toMatchObject({ by: "jo" });
  });

  it("stamps nothing for a Viewer, a Member, a person with no sight of the product, or no person on a hub", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const { product, first } = await board();
    const key = `amendment:${first.id}`;
    await open(key, { person: "vi", productId: product.id, role: "viewer" });
    await open(key, { person: "mem", productId: product.id, role: "member" });
    await open(key, { person: "out", productId: product.id, role: null });
    await open(key, { person: null, productId: product.id, role: "admin" });
    expect((await opens([first.id]))[first.id]).toBeNull();
    // The open is still each person's read mark.
    expect((await connection.db.prepare("SELECT opened_at FROM inbox_reads WHERE key = ? AND person_id = ?").get(key, "vi")) ?? null).not.toBeNull();
  });

  it("stamps nothing on an amendment already answered", async () => {
    const { product, first } = await board();
    await settleAmendment(first.id, "rejected", "Not now.", null);
    await open(`amendment:${first.id}`, { person: "tom", productId: product.id, role: "admin" });
    expect((await opens([first.id]))[first.id]).toBeNull();
  });

  it("stamps the Mac's one person, who carries no person id, where the board is not a hub", async () => {
    const { product, first } = await board();
    await open(`amendment:${first.id}`, { person: null, productId: product.id, role: "admin" });
    expect((await opens([first.id]))[first.id]).toMatchObject({ by: null });
  });
});
