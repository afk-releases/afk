import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { connection } from "./store/bound/connection";
import { createProduct, setProductRole } from "./store/bound/products";
import { moveSweepMark } from "./store/bound/sweep-reads";
import { createSession } from "./store/bound/sessions";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { PRODUCT_JOBS } from "./session-specs";
import { LANDINGS_SWEEP_LISTED } from "./landings-sweep";
import { opsHubClause, opsHubFacts, opsHubParagraph, type OpsHubDeps } from "./ops-hub-briefing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

/**
 * The ops manager's briefing names the `hub` deliveries past its sweep mark
 * (AFK-13266): each rendering from scripted reads, then the store's own
 * read and the role's spec as a session starts.
 */

const NOW = new Date("2026-12-06T12:00:00.000Z");
const MARK = "2026-12-02T13:02:22.511Z";
const at = (h: number) => new Date(Date.parse(MARK) + h * 3_600_000).toISOString();
const sha = (i: number) => `${String(i).padStart(2, "0")}${"ab".repeat(19)}`;

function deps(mark: string | null, deliveries: { version: string; deliveredAt: string }[]): OpsHubDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    mark: async () => mark,
    delivered: async (_p, since, until) => {
      asked.push(`${since}..${until}`);
      return deliveries.filter((d) => d.deliveredAt > since && d.deliveredAt <= until);
    },
  };
}

describe("the ops manager's hub paragraph", () => {
  it("lists each delivery past the mark and says to read from it without since, again while cut, before the wake's own work", async () => {
    const d = deps(MARK, [
      { version: sha(0), deliveredAt: at(-1) },
      { version: sha(1), deliveredAt: at(1) },
      { version: sha(2), deliveredAt: at(2) },
    ]);
    const text = await opsHubParagraph("p", NOW, d);
    expect(d.asked).toEqual([`${MARK}..${NOW.toISOString()}`]);
    expect(text).toBe(
      [
        `As this session started, at ${NOW.toISOString()}, \`hub\` had taken 2 deliveries since your role's sweep mark, ${MARK}, which no session of your role has read:`,
        `- ${sha(1).slice(0, 12)} at ${at(1)}`,
        `- ${sha(2).slice(0, 12)} at ${at(2)}`,
        "Before this wake's own work, call read_sweep without since: it reads from your mark and moves the mark to where it reaches. While its answer says `cut`, call it again without since, until the mark is past the last delivery above. Then work each delivery's readings at an install, as *Ops standing holds* says. A wake told to this session later calls read_sweep without since before its own work, since this list is not read again.",
      ].join("\n"),
    );
  });

  it("says a single delivery as one", async () => {
    const text = await opsHubParagraph("p", NOW, deps(MARK, [{ version: sha(1), deliveredAt: at(1) }]));
    expect(text).toContain("`hub` had taken a delivery since your role's sweep mark");
  });

  it("lists the newest past its cap and counts the rest", async () => {
    const all = Array.from({ length: LANDINGS_SWEEP_LISTED + 3 }, (_, i) => ({ version: sha(i), deliveredAt: at(i + 1) }));
    const text = (await opsHubParagraph("p", NOW, deps(MARK, all)))!;
    expect(text).toContain(`\`hub\` had taken ${LANDINGS_SWEEP_LISTED + 3} deliveries`);
    expect(text).not.toContain(`- ${sha(2).slice(0, 12)} `);
    expect(text).toContain(`- ${sha(3).slice(0, 12)} at ${at(4)}`);
    expect(text).toContain(`- ${sha(LANDINGS_SWEEP_LISTED + 2).slice(0, 12)} at ${at(LANDINGS_SWEEP_LISTED + 3)}`);
    expect(text).toContain("- and 3 more before them, which read_sweep lists");
    expect(text.split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- and")).length).toBe(LANDINGS_SWEEP_LISTED);
  });

  it("says no read is needed where nothing is past the mark", async () => {
    const text = await opsHubParagraph("p", NOW, deps(MARK, [{ version: sha(0), deliveredAt: at(-1) }]));
    expect(text).toBe(
      `As this session started, at ${NOW.toISOString()}, no \`hub\` delivery had finished since your role's sweep mark, ${MARK}, so this wake needs no read_sweep call for one. A wake told to this session later calls read_sweep without since before its own work, since this list is not read again.`,
    );
  });

  it("with no mark, lists the day's deliveries and gives the since to read from, since a bare read is refused", async () => {
    const dayBack = new Date(NOW.getTime() - 24 * 3_600_000).toISOString();
    const d = deps(null, [
      { version: sha(0), deliveredAt: "2026-12-05T06:00:00.000Z" },
      { version: sha(1), deliveredAt: "2026-12-06T06:00:00.000Z" },
    ]);
    const text = (await opsHubParagraph("p", NOW, d))!;
    expect(d.asked).toEqual([`${dayBack}..${NOW.toISOString()}`]);
    expect(text).toContain("your role kept no sweep mark on this product, and `hub` had taken a delivery in the day before:");
    expect(text).toContain(`- ${sha(1).slice(0, 12)} at 2026-12-06T06:00:00.000Z`);
    expect(text).toContain(`call read_sweep with since ${dayBack}: the mark is recorded where it reaches`);
    expect(text).not.toContain("call read_sweep without since: it reads from your mark");
  });

  it("says nothing with no mark and no delivery in the day, as on a product with no hub", async () => {
    expect(await opsHubParagraph("p", NOW, deps(null, []))).toBeNull();
  });

  it("says the read failed, and to read anyway, rather than failing the session's start", async () => {
    const failing: OpsHubDeps = { mark: async () => MARK, delivered: async () => Promise.reject(new Error("the store is away")) };
    const facts = await opsHubFacts("p", NOW, failing);
    expect(facts).toEqual({ readAt: NOW.toISOString(), unread: "the store is away" });
    expect(opsHubClause(facts)).toBe(
      `As this session started, at ${NOW.toISOString()}, afk couldn't read which \`hub\` deliveries are past your role's sweep mark (the store is away). So call read_sweep without since before this wake's own work, and work any \`hub\` delivery it lists as *Ops standing holds* says.`,
    );
    const markFails: OpsHubDeps = { mark: async () => Promise.reject(new Error("no settings")), delivered: async () => [] };
    expect(await opsHubParagraph("p", NOW, markFails)).toContain("(no settings)");
  });
});

/** A `hub` delivery that finished at `finishedAt`. */
async function delivered(productId: string, version: string, finishedAt: string): Promise<void> {
  await connection.db
    .prepare(`INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, created_at, finished_at) VALUES (?, ?, 'hub', ?, 'delivered', '[]', '', ?, ?)`)
    .run(randomUUID(), productId, version, finishedAt, finishedAt);
}

describe("the ops manager's briefing", () => {
  it("reads the ops manager's own mark, never the tech lead's, and the hub's deliveries alone", async () => {
    const product = await createProduct(`Ops hub ${randomUUID().slice(0, 6)}`, { clientId: PERSONAL_CLIENT_ID });
    const base = Date.now() - 3 * 3_600_000;
    const t = (h: number) => new Date(base + h * 3_600_000).toISOString();
    await moveSweepMark("ops_manager", product.id, t(0));
    await moveSweepMark("tech_lead", product.id, t(2));
    await delivered(product.id, sha(1), t(1));
    await delivered(product.id, sha(2), t(2.5));
    await connection.db
      .prepare(`INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, created_at, finished_at) VALUES (?, ?, 'stg-hub', ?, 'delivered', '[]', '', ?, ?)`)
      .run(randomUUID(), product.id, sha(3), t(1.5), t(1.5));
    const text = (await opsHubParagraph(product.id))!;
    expect(text).toContain(`\`hub\` had taken 2 deliveries since your role's sweep mark, ${t(0)}`);
    expect(text).toContain(`- ${sha(1).slice(0, 12)} at ${t(1)}`);
    expect(text).not.toContain(sha(3).slice(0, 12));
  });

  it("carries the paragraph where the seat is served read_sweep, and not where the role is off", async () => {
    const product = await createProduct(`Ops briefing ${randomUUID().slice(0, 6)}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "ops_manager", true);
    const mark = new Date(Date.now() - 3_600_000).toISOString();
    const finished = new Date(Date.now() - 1_800_000).toISOString();
    await moveSweepMark("ops_manager", product.id, mark);
    await delivered(product.id, sha(7), finished);
    const session = await createSession("product", product.id, "Ops manager", "ops_manager");
    const on = await PRODUCT_JOBS.ops_manager(product.id, session.id);
    expect(on.systemPromptAppend).toContain(`\`hub\` had taken a delivery since your role's sweep mark, ${mark}`);
    expect(on.systemPromptAppend).toContain(`- ${sha(7).slice(0, 12)} at ${finished}`);
    // With the role off its seat holds no read_sweep (`harness-mcp.ts`), so nothing tells it to call one.
    await setProductRole(product.id, "ops_manager", false);
    const off = await PRODUCT_JOBS.ops_manager(product.id, session.id);
    expect(off.systemPromptAppend).not.toContain("sweep mark");
  });
});
