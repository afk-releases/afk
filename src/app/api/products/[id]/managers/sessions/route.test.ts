import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { recordSpend } from "@/lib/store/bound/spend";
import { countStatements } from "@/lib/store/connection";
import { withSessionSpend } from "@/lib/spend-figure";
import type { RoleSessionsPayload } from "@/lib/domain/role-pages";
import { GET } from "./route";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const get = async (productId: string, query = "") =>
  await GET(new Request(`http://afk.test/api/products/${productId}/managers/sessions${query}`), {
    params: Promise.resolve({ id: productId }),
  });

describe("GET /api/products/[id]/managers/sessions", () => {
  it("prices every role's page, and an older page alike, by the sessions it lists (AFK-2961)", async () => {
    const p = await createProduct(`Roles ${Math.random().toString(36).slice(2)}`);
    await setProductRole(p.id, "tech_lead", true);
    await setProductRole(p.id, "ops_manager", true);
    const lead = await createSession("product", p.id, "Tech lead wake", "tech_lead");
    const ops = await createSession("product", p.id, "Ops wake", "ops_manager");
    const quiet = await createSession("product", p.id, "Quiet wake", "ops_manager");
    await recordSpend({ source: "session", costUsd: 3, sessionId: lead.id });
    await recordSpend({ source: "session", costUsd: 5, sessionId: ops.id });

    const { roles } = (await (await get(p.id)).json()) as RoleSessionsPayload;
    const priced = Object.fromEntries(roles.flatMap((r) => r.sessions.map((s) => [s.id, s.spendUsd ?? null])));
    expect(priced).toEqual({ [lead.id]: 3, [ops.id]: 5, [quiet.id]: null });
    const older = (await (await get(p.id, "?role=ops_manager")).json()) as { sessions: { id: string; spendUsd?: number }[] };
    expect(Object.fromEntries(older.sessions.map((s) => [s.id, s.spendUsd ?? null]))).toEqual({ [ops.id]: 5, [quiet.id]: null });
  });

  it("prices an empty list without a statement", async () => {
    const { count, value } = await countStatements(() => withSessionSpend([], { productId: "none" }));
    expect(value).toEqual([]);
    expect(count).toBe(0);
  });

  it("counts today from the board's midnight, not the process's (AFK-2761)", async () => {
    // 03:00 UTC on 14 Oct is still the 13th in New York, whose day began at 04:00 UTC on the 13th.
    vi.stubEnv("AFK_TIME_ZONE", "America/New_York");
    vi.stubEnv("TZ", "UTC");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-14T03:00:00Z") });
    const p = await createProduct(`Today ${Math.random().toString(36).slice(2)}`);
    await setProductRole(p.id, "tech_lead", true);
    const lead = await createSession("product", p.id, "Tech lead wake", "tech_lead");
    // The board's today, though the process's yesterday.
    await recordSpend({ source: "session", costUsd: 2, sessionId: lead.id, at: "2026-10-13T12:00:00Z" });
    // The board's yesterday.
    await recordSpend({ source: "session", costUsd: 7, sessionId: lead.id, at: "2026-10-13T03:00:00Z" });

    const { roles } = (await (await get(p.id)).json()) as RoleSessionsPayload;
    expect(roles.find((r) => r.role === "tech_lead")?.todayUsd).toBe(2);
  });
});
