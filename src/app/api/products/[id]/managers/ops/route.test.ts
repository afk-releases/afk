import { describe, expect, it } from "vitest";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { connection } from "@/lib/store/bound/connection";
import { countStatements } from "@/lib/store/connection";
import { OPS_POLICY_TITLE } from "@/lib/domain/sessions";
import type { OpsSectionPayload } from "@/lib/domain/role-pages";
import { GET } from "./route";

/**
 * The ops manager's tab's read (AFK-5363): its statements stay the same
 * however many writes to the Ops policy the user accepted, and however many
 * times the ops manager stopped on the user, since every session it names is
 * read in one statement and linked in one read per kind of place.
 */

const get = async (productId: string) =>
  await GET(new Request(`http://afk.test/api/products/${productId}/managers/ops`), {
    params: Promise.resolve({ id: productId }),
  });

/** A product whose accepted Ops policy has `edits` accepted writes, each by an ops manager session, and `rests` needs_you rests. */
async function board(edits: number, rests: number) {
  const p = await createProduct(`Ops ${Math.random().toString(36).slice(2)}`);
  const policy = await createDoc({ productId: p.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "# Ops policy\n\n```ops-schedule\nsoak: 24h\n```\n");
  await setDocAccepted(policy.id, true);
  const edit = connection.db.prepare("INSERT INTO document_edits (document_id, session_id, kind, at) VALUES (?, ?, 'edit', ?)");
  for (let i = 0; i < edits; i++) {
    const s = await createSession("product", p.id, `Policy edit ${i}`, "ops_manager");
    await edit.run(policy.id, s.id, new Date(Date.now() - (i + 1) * 60_000).toISOString());
  }
  const rest = connection.db.prepare("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'rest', ?, ?)");
  for (let i = 0; i < rests; i++) {
    const s = await createSession("product", p.id, `Woke you ${i}`, "ops_manager");
    await rest.run(s.id, JSON.stringify({ state: "needs_you", line: `Asks about ${i}` }), new Date(Date.now() - (i + 1) * 60_000).toISOString());
  }
  return p;
}

async function look(productId: string) {
  const { value, count, statements } = await countStatements(() => get(productId));
  return { body: (await value.json()) as OpsSectionPayload, count, statements };
}

describe("GET /api/products/[id]/managers/ops", () => {
  it("reads the same statements at 1 and at 236 accepted policy writes, each named and linked", async () => {
    const one = await look((await board(1, 1)).id);
    const p = await board(236, 1);
    const many = await look(p.id);
    // Beside them the policy's own stamp, which no card set.
    const edits = many.body.accepted.filter((a) => a.kind === "edit");
    expect(edits).toHaveLength(236);
    expect(edits[0]).toMatchObject({ kind: "edit", sessionTitle: "Policy edit 0" });
    expect(edits[0].href).toContain(`/p/${(await connection.db.prepare("SELECT slug FROM products WHERE id = ?").get(p.id) as { slug: string }).slug}/`);
    expect(many.count, many.statements.join("\n")).toBe(one.count);
  });

  it("reads the same statements at 1 and at 10 Woke you rows, each linked", async () => {
    const one = await look((await board(1, 1)).id);
    const many = await look((await board(1, 10)).id);
    expect(many.body.wokeYou.map((r) => r.title)).toEqual(Array.from({ length: 10 }, (_, i) => `Woke you ${i}`));
    expect(many.body.wokeYou.every((r) => r.href?.includes("?session="))).toBe(true);
    expect(many.count, many.statements.join("\n")).toBe(one.count);
  });
});
