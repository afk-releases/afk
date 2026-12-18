import { describe, expect, it } from "vitest";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { connection } from "@/lib/store/bound/connection";
import { upsertExpiry } from "@/lib/store/bound/expiries";
import { recordOpsWake } from "@/lib/store/bound/ops";
import { expirySubject } from "@/lib/ops-wakes";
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

/**
 * `expiries` entries on the product's register, all but `undated` of them
 * dated, every other dated one already woken for, as the sweep leaves them.
 */
async function register(productId: string, expiries: number, undated: number) {
  for (let i = 0; i < expiries; i++) {
    const dated = i >= undated;
    const row = await upsertExpiry({
      productId,
      service: `Service ${i}`,
      whatLapses: "a key",
      expiresAt: dated ? new Date(Date.now() + (i + 1) * 86_400_000).toISOString() : null,
      leadDays: null,
    });
    if (dated && i % 2 === 0) await recordOpsWake(productId, "expiry", expirySubject(row));
  }
}

/**
 * A board shaped like afk's (AFK-13014): `sessions` ops manager sessions
 * made over the 44 days the Woke you read reaches, each with a rest, every
 * third of them needs_you, beside a todo's Do whose `others` needs_you rests
 * are the board's other rests, and 26 expiries, 23 of them dated.
 */
async function afkShaped(sessions: number, others: number) {
  const p = await board(1, 1);
  const day = 86_400_000;
  await connection.db.prepare(
    `INSERT INTO sessions (id, altitude, attach_id, title, mode, status, created_at)
     SELECT ? || '-' || g, 'product', ?, 'Wake ' || g, 'ops_manager', 'ended', ?::timestamptz - make_interval(secs => g * ?::float8)
       FROM generate_series(1, ?::int) g`,
  ).run(p.id, p.id, new Date().toISOString(), (44 * day) / 1000 / sessions, sessions);
  await connection.db.prepare(
    `INSERT INTO session_events (session_id, type, payload, created_at)
     SELECT s.id, 'rest', json_build_object('state', CASE WHEN substring(s.title from 6)::int % 3 = 0 THEN 'needs_you' ELSE 'done' END, 'line', s.title), s.created_at + interval '1 minute'
       FROM sessions s WHERE s.altitude = 'product' AND s.attach_id = ? AND s.title LIKE 'Wake %'`,
  ).run(p.id);
  const other = await createSession("product", (await createProduct(`Other ${Math.random().toString(36).slice(2)}`)).id, "Elsewhere", "do");
  await connection.db.prepare(
    `INSERT INTO session_events (session_id, type, payload, created_at)
     SELECT ?, 'rest', '{"state":"needs_you","line":"Not the ops manager"}'::json, now() - make_interval(secs => g)
       FROM generate_series(1, ?::int) g`,
  ).run(other.id, others);
  await register(p.id, 26, 3);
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

  it("reads as many statements on a board shaped like afk's as on one with a single wake and expiry", async () => {
    const small = await board(1, 1);
    await register(small.id, 1, 0);
    const one = await look(small.id);
    const p = await afkShaped(1_700, 500);
    const many = await look(p.id);
    // The newest ten needs_you rests of its ops manager, none of another session's.
    expect(many.body.wokeYou).toHaveLength(10);
    expect(many.body.wokeYou.map((r) => r.title)).toEqual(["Woke you 0", ...Array.from({ length: 9 }, (_, i) => `Wake ${3 * (i + 1)}`)]);
    expect(many.body.wokeYou.map((r) => r.at)).toEqual([...many.body.wokeYou.map((r) => r.at)].sort().reverse());
    expect(many.body.expiries).toHaveLength(26);
    expect(many.count, many.statements.join("\n")).toBe(one.count);
  });
});

describe("the team a product another team runs is for (AFK-14305)", () => {
  it("names the team on an unmanaged product, and nothing on one afk runs", async () => {
    const run = await createProduct(`Ops ${Math.random().toString(36).slice(2)}`);
    const other = await createProduct(`payments-api ${Math.random().toString(36).slice(2)}`, { managed: false });
    const read = async (id: string) => (await (await get(id)).json()) as OpsSectionPayload;
    expect((await read(other.id)).team).toBe(other.name);
    expect(await read(run.id)).not.toHaveProperty("team");
  });
});
