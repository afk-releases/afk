import { describe, expect, it, vi } from "vitest";

/**
 * Audit past a page of decisions (AFK-8984): the page shows the newest
 * `AUDIT_SHOWN` and says how many the month holds, and both exports stream
 * every decision of the month, newest first, past the 2,000 they once
 * stopped at.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-audit-pages-"));
});

const db = { ...(await import("@/lib/store/bound/audit")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/connection")) };
const { GET } = await import("./route");
const { AUDIT_SHOWN } = await import("@/lib/audit");
const { AUDIT_PAGE } = await import("@/lib/domain/delivery-chains");

const MONTH = "2026-10";

/** `n` decisions on a product in October, a second apart, in one statement: Sam's, and the last one Ada's. */
async function decided(productId: string, n: number) {
  await db.connection.db
    .prepare(
      `INSERT INTO audit_decisions (id, at, person_id, person_name, as_role, as_source, kind, verdict, what, on_ref, client_id, product_id, gate, approver_group, policy_doc_id, policy_accepted_at)
       SELECT 'd-' || ? || '-' || i, timestamptz '2026-10-01T00:00:00Z' + i * interval '1 second', CASE WHEN i = ? THEN 'p-ada' ELSE 'p-sam' END, CASE WHEN i = ? THEN 'Ada' ELSE 'Sam' END,
              'Admin', 'the hub''s chart', 'setting', NULL, 'Decision ' || i, NULL, NULL, ?, NULL, NULL, NULL, NULL
         FROM generate_series(1, ?) AS i`,
    )
    .run(productId, n, n, productId, n);
}

const get = (q: string) => GET(new Request(`http://hub/api/audit?${q}`, { headers: { "x-afk-person": "person:x" } }));

describe("Audit past a page (AFK-8984)", () => {
  it("shows the newest page and counts the rest, and exports every decision as CSV and JSON", async () => {
    const p = await db.createProduct(`Audited ${Math.random().toString(36).slice(2)}`);
    await decided(p.id, AUDIT_PAGE + 150);
    const page = (await (await get(`product=${p.id}&month=${MONTH}`)).json()) as { rows: { what: string }[]; total: number; matching: number; people: { name: string }[] };
    expect(page.rows).toHaveLength(AUDIT_SHOWN);
    expect(page.rows[0].what).toBe(`Decision ${AUDIT_PAGE + 150}`);
    expect(page).toMatchObject({ total: AUDIT_PAGE + 150, matching: AUDIT_PAGE + 150 });
    expect(page.people.map((x) => x.name)).toEqual(["Ada", "Sam"]);
    // A person's cut counts their own.
    expect(((await (await get(`product=${p.id}&month=${MONTH}&person=p-ada`)).json()) as { matching: number; total: number })).toMatchObject({ matching: 1, total: AUDIT_PAGE + 150 });

    const csv = await (await get(`product=${p.id}&month=${MONTH}&format=csv`)).text();
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(AUDIT_PAGE + 150 + 1);
    expect(lines[0]).toMatch(/^When,Who,/);
    expect(lines.at(-1)).toContain("Decision 1");

    const json = JSON.parse(await (await get(`product=${p.id}&month=${MONTH}&format=json`)).text()) as { scope: string; month: string; rows: { what: string }[] };
    expect(json.month).toBe(MONTH);
    expect(json.rows).toHaveLength(AUDIT_PAGE + 150);
    expect(new Set(json.rows.map((r) => r.what)).size).toBe(AUDIT_PAGE + 150);
    expect(json.rows.at(-1)!.what).toBe("Decision 1");
  });

  it("reads every decision where a read names no most, past the 10,000 it once held to, as the record of changes reads its acceptances", async () => {
    const p = await db.createProduct(`Accepted ${Math.random().toString(36).slice(2)}`);
    await decided(p.id, 10_050);
    expect(await db.listDecisions({ productId: p.id, limit: null })).toHaveLength(10_050);
    expect(await db.listDecisions({ productId: p.id })).toHaveLength(AUDIT_PAGE);
  });

  it("exports an empty month as a header and an empty list", async () => {
    const p = await db.createProduct(`Unaudited ${Math.random().toString(36).slice(2)}`);
    expect((await (await get(`product=${p.id}&month=${MONTH}&format=csv`)).text()).split("\r\n").filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(await (await get(`product=${p.id}&month=${MONTH}&format=json`)).text()).rows).toEqual([]);
  });
});
