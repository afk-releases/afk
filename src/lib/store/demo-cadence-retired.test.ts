import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * The step that retires the recurring sitting (AFK-1955), run again over a
 * store holding cadence products its own run never saw: every cadence
 * column cleared, and each cadence product's newest open deck made history —
 * held where a slide on it was answered, failed (and announced, so no push
 * goes) where nobody sat it.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261029020407_demo-cadence-retired.sql"), "utf8");

async function step(conn: ReturnType<typeof openConnection>) {
  for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
    await conn.db.prepare(statement).run();
  }
}

type Cadence = { demo_cadence_interval_days: number | null; demo_cadence_hour: number | null; last_demo_wake_at: string | null };

describe("the recurring sitting retired (AFK-1955)", () => {
  it("fails an unattended cadence deck, holds an attended one, clears the cadence, and leaves a product without one alone", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const cadenced = async (name: string) => {
      const p = await store.createProduct(`${name} ${Math.random()}`);
      await conn.db
        .prepare("UPDATE products SET demo_cadence_interval_days = 7, demo_cadence_hour = 9, last_demo_wake_at = now() WHERE id = ?")
        .run(p.id);
      return p;
    };
    const cadence = async (id: string) =>
      (await conn.db.prepare("SELECT demo_cadence_interval_days, demo_cadence_hour, last_demo_wake_at FROM products WHERE id = ?").get(id)) as Cadence;

    // Nobody sat it: an older deck under it stays as it was.
    const unattended = await cadenced("Unattended");
    const older = await store.createDeck(unattended.id);
    await store.addSlide(older.id, { kind: "proposal", title: "Old", line: "l" });
    const quiet = await store.createDeck(unattended.id, { sessionId: "gone" });
    await store.addSlide(quiet.id, { kind: "proposal", title: "Bookings", line: "l" });
    await store.addSlide(quiet.id, { kind: "note", title: "Opening", line: "l" });
    await store.answerSlide((await store.listSlidesForDeck(quiet.id))[1].id, "noted", null);

    // Sat part-way: one slide answered, one still open.
    const attended = await cadenced("Attended");
    const sat = await store.createDeck(attended.id);
    const answered = await store.addSlide(sat.id, { kind: "proposal", title: "Bookings", line: "l" });
    await store.addSlide(sat.id, { kind: "proposal", title: "Tickets", line: "l" });
    await store.answerSlide(answered.id, "redirected", "smaller");

    // A deck already failed keeps its own reason.
    const failed = await cadenced("Failed");
    const broken = await store.createDeck(failed.id, { sessionId: "broken" });
    await store.failAssembly(broken.id, "the product manager got stuck and stopped");

    // No cadence: its open deck is a kick-off, untouched.
    const plain = await store.createProduct(`Plain ${Math.random()}`);
    const kickOff = await store.createDeck(plain.id, { sessionId: "preparing" });
    await store.addSlide(kickOff.id, { kind: "roadmap", title: "Next", line: "l" });

    await step(conn);

    const q = (await store.getDeck(quiet.id))!;
    expect(q.heldAt).toBeNull();
    expect(q.assemblyFailedAt).not.toBeNull();
    expect(q.assemblyFailedReason).toBe("retired with the recurring sitting");
    expect(q.announcedAt).not.toBeNull();
    expect(await store.getDeck(older.id)).toMatchObject({ heldAt: null, assemblyFailedAt: null, announcedAt: null });

    const s = (await store.getDeck(sat.id))!;
    expect(s.heldAt).not.toBeNull();
    expect(s.assemblyFailedAt).toBeNull();
    expect(s.announcedAt).not.toBeNull();

    expect((await store.getDeck(broken.id))!.assemblyFailedReason).toBe("the product manager got stuck and stopped");

    for (const p of [unattended, attended, failed]) {
      expect(await cadence(p.id)).toEqual({ demo_cadence_interval_days: null, demo_cadence_hour: null, last_demo_wake_at: null });
    }
    expect(await store.getDeck(kickOff.id)).toMatchObject({ heldAt: null, assemblyFailedAt: null, announcedAt: null, assemblySessionId: "preparing" });

    // Again, it changes nothing.
    const before = await store.getDeck(quiet.id);
    await step(conn);
    expect(await store.getDeck(quiet.id)).toEqual(before);
    expect((await store.getDeck(sat.id))!.heldAt).toBe(s.heldAt);
  });
});
